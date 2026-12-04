-- Phase 0: direct-to-Storage uploads. PREPARED, NOT APPLIED. Review, then run ONCE in the SQL Editor (staging first).
-- Do not rerun 20261128000000_durable_extraction_jobs.sql; this file does not touch it.
--
-- Flow: create_upload_intent (server) -> browser PUTs the PDF to a signed Storage URL -> finalize_upload_intent (server,
-- after it downloaded and validated the object) creates the document row -> enqueue_extraction_job (existing queue).
--
-- Access model (same as the rest of the schema)
--   * upload_intents is server-only: RLS on with NO policies, every browser-role privilege revoked. Only service_role.
--   * Every function is SECURITY INVOKER (no privilege escalation), search_path = '', EXECUTE revoked from PUBLIC, anon and
--     authenticated and granted to service_role only. p_user_id is passed by server code from the verified session,
--     never from a request body. The functions cannot read auth.uid(): a service-role call carries no end-user JWT.
--   * The storage path is built here (<user_id>/<document_id>.pdf, the path every document already uses) from two
--     server-generated UUIDs; the client never supplies, and the table CHECKs, the path.
--
-- Time model
--   * expires_at      finalize deadline (short; chosen by the server). Not finalized by then = abandoned.
--   * url_expires_at  when the signed upload URL stops working. Supabase fixes this at 2 hours and it cannot be
--                     shortened, so a PDF can still land after expires_at. An object is deleted only after
--                     url_expires_at + grace, when nothing can write to that path any more.
--
-- Quota
--   * Pending uploads (state 'pending', not past expires_at) are capped per customer, and a customer's pending uploads
--     count as at least one page each against the monthly page limit. Both are checked under one per-customer advisory
--     lock, so concurrent intents cannot pass together.
--   * The exact page count is unknown until the PDF is read, so the exact page check stays where it always was:
--     enqueue_extraction_job. Usage accounting is untouched.

-- ---------- upload_intents ----------

create table public.upload_intents (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  document_id uuid not null unique,                      -- the id the document will have; also the idempotency anchor
  storage_path text not null unique,
  file_name text not null check (length(file_name) between 1 and 255),
  declared_size bigint not null check (declared_size between 1 and 20971520),  -- 20 MB, the bucket limit
  state text not null default 'pending' check (state in ('pending', 'finalized', 'rejected', 'expired')),
  expires_at timestamptz not null,
  url_expires_at timestamptz not null,
  finalized_at timestamptz,
  finalize_claimed_until timestamptz,                    -- lease: one request at a time downloads and inspects the PDF
  object_removed_at timestamptz,                         -- set by cleanup once the object is gone for good
  created_at timestamptz not null default now(),
  check (storage_path = user_id::text || '/' || document_id::text || '.pdf'),
  check (url_expires_at >= expires_at),
  check ((state = 'finalized') = (finalized_at is not null))
);
create index upload_intents_user_pending_idx on public.upload_intents (user_id, expires_at) where state = 'pending';
create index upload_intents_cleanup_idx on public.upload_intents (url_expires_at) where object_removed_at is null and state <> 'finalized';

alter table public.upload_intents enable row level security;  -- no policies: browser roles can never read or write it
revoke all on table public.upload_intents from public, anon, authenticated;
grant select, insert, update, delete on table public.upload_intents to service_role;

-- ---------- create_upload_intent ----------

-- Returns {id, document_id, storage_path, expires_at, reused}. A second call for the same file name and size while that
-- intent is still pending (double click, browser retry, page reload) returns the same intent instead of a new one.
-- Refuses with QU001 (too many pending uploads) or QP001 (monthly page limit already used up by usage, queued work and
-- pending uploads). Limits null = not enforced.
create function public.create_upload_intent(p_user_id uuid, p_file_name text, p_size bigint, p_ttl_seconds int, p_max_pending int default null, p_max_pages_month int default null)
returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare
  v public.upload_intents;
  v_pending int;
  v_used bigint;
  v_doc uuid := gen_random_uuid();
begin
  if p_user_id is null or p_file_name is null or length(p_file_name) not between 1 and 255
     or p_size is null or p_size not between 1 and 20971520 or p_ttl_seconds is null or p_ttl_seconds not between 60 and 7200 then
    raise exception 'create_upload_intent: invalid arguments' using errcode = '22023';
  end if;
  if p_max_pending < 1 or p_max_pages_month < 1 then
    raise exception 'create_upload_intent: limits must be positive' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('public.create_upload_intent:' || p_user_id::text, 0));

  select * into v from public.upload_intents i
   where i.user_id = p_user_id and i.state = 'pending' and i.file_name = p_file_name and i.declared_size = p_size
     and i.expires_at > now() + interval '5 minutes'
   order by i.created_at desc limit 1;
  if found then
    return jsonb_build_object('id', v.id, 'document_id', v.document_id, 'storage_path', v.storage_path, 'expires_at', v.expires_at, 'reused', true);
  end if;

  select count(*) into v_pending from public.upload_intents i where i.user_id = p_user_id and i.state = 'pending' and i.expires_at > now();
  if p_max_pending is not null and v_pending >= p_max_pending then
    raise exception 'create_upload_intent: too many pending uploads' using errcode = 'QU001';
  end if;
  if p_max_pages_month is not null then
    select coalesce((select sum(u.pages) from public.usage_records u
                      where u.user_id = p_user_id and u.period_start = (date_trunc('month', now() at time zone 'utc'))::date), 0)
         + coalesce((select sum(d.pages) from public.extraction_jobs j join public.documents d on d.id = j.document_id
                      where j.user_id = p_user_id and j.status in ('queued', 'running')), 0)
      into v_used;
    if v_used + v_pending + 1 > p_max_pages_month then
      raise exception 'create_upload_intent: monthly page limit reached' using errcode = 'QP001';
    end if;
  end if;

  insert into public.upload_intents (user_id, document_id, storage_path, file_name, declared_size, expires_at, url_expires_at)
  values (p_user_id, v_doc, p_user_id::text || '/' || v_doc::text || '.pdf', p_file_name, p_size,
          now() + make_interval(secs => p_ttl_seconds), now() + interval '2 hours')
  returning * into v;
  return jsonb_build_object('id', v.id, 'document_id', v.document_id, 'storage_path', v.storage_path, 'expires_at', v.expires_at, 'reused', false);
end $$;

-- ---------- claim_upload_finalize ----------

-- Takes a short lease so only one request at a time downloads and inspects the PDF. It decides nothing about the file and
-- changes no state: finalize_upload_intent stays the only transition, under its own row lock, so a duplicate that gets
-- past a lost or expired lease still creates nothing twice. Outcomes: claimed | busy (another request holds a live
-- lease) | already_finalized (+ document_id) | not_found | expired | not_pending. A crashed holder's lease just expires.
create function public.claim_upload_finalize(p_user_id uuid, p_intent_id uuid, p_lease_seconds int default 60)
returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare
  v public.upload_intents;
begin
  if p_user_id is null or p_intent_id is null or p_lease_seconds is null or p_lease_seconds not between 5 and 300 then
    raise exception 'claim_upload_finalize: invalid arguments' using errcode = '22023';
  end if;
  select * into v from public.upload_intents i where i.id = p_intent_id and i.user_id = p_user_id for update;
  if not found then
    return jsonb_build_object('outcome', 'not_found');
  end if;
  if v.state = 'finalized' then
    return jsonb_build_object('outcome', 'already_finalized', 'document_id', v.document_id);
  end if;
  if v.state <> 'pending' then
    return jsonb_build_object('outcome', 'not_pending');
  end if;
  if v.expires_at <= now() then
    return jsonb_build_object('outcome', 'expired');
  end if;
  if v.finalize_claimed_until > now() then
    return jsonb_build_object('outcome', 'busy');
  end if;
  update public.upload_intents set finalize_claimed_until = now() + make_interval(secs => p_lease_seconds) where id = v.id;
  return jsonb_build_object('outcome', 'claimed');
end $$;

-- Gives the lease up after a transient failure so a retry need not wait for it to expire. Harmless if it was already
-- taken over: the worst case is one extra inspection, never a second document.
create function public.release_upload_finalize(p_user_id uuid, p_intent_id uuid)
returns void
language plpgsql security invoker set search_path = '' as $$
begin
  update public.upload_intents set finalize_claimed_until = null where id = p_intent_id and user_id = p_user_id and state = 'pending';
end $$;

-- ---------- finalize_upload_intent ----------

-- The caller has already downloaded the object and validated it (size, PDF structure, pages, quality). One transaction:
-- lock the intent, check its state, insert the document (status 'queued', or 'on_hold' for quality warnings) and mark
-- the intent finalized. Repeating it returns the same document and creates nothing. Outcomes:
--   created | already_finalized  -> document_id
--   not_found | expired | not_pending | size_mismatch | invalid
create function public.finalize_upload_intent(p_user_id uuid, p_intent_id uuid, p_size bigint, p_pages int, p_status text, p_quality jsonb)
returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare
  v public.upload_intents;
begin
  if p_user_id is null or p_intent_id is null then
    raise exception 'finalize_upload_intent: user and intent are required' using errcode = '22004';
  end if;
  select * into v from public.upload_intents i where i.id = p_intent_id and i.user_id = p_user_id for update;
  if not found then
    return jsonb_build_object('outcome', 'not_found');
  end if;
  if v.state = 'finalized' then
    return jsonb_build_object('outcome', 'already_finalized', 'document_id', v.document_id);
  end if;
  if v.state <> 'pending' then
    return jsonb_build_object('outcome', 'not_pending');
  end if;
  if v.expires_at <= now() then
    return jsonb_build_object('outcome', 'expired');
  end if;
  if p_size is distinct from v.declared_size then
    return jsonb_build_object('outcome', 'size_mismatch');
  end if;
  if p_pages is null or p_pages < 1 or p_status not in ('queued', 'on_hold') then
    return jsonb_build_object('outcome', 'invalid');
  end if;
  insert into public.documents (id, user_id, kind, file_name, storage_path, size_bytes, pages, status, quality)
  values (v.document_id, v.user_id, 'invoice', v.file_name, v.storage_path, p_size, p_pages, p_status, p_quality);
  update public.upload_intents set state = 'finalized', finalized_at = now() where id = v.id;
  return jsonb_build_object('outcome', 'created', 'document_id', v.document_id);
end $$;

-- ---------- reject_upload_intent ----------

-- The uploaded object failed validation (or its URL could not be issued): the intent can no longer be finalized and
-- stops counting as pending. The object itself is removed by cleanup once the URL is dead. True when it changed.
create function public.reject_upload_intent(p_user_id uuid, p_intent_id uuid)
returns boolean
language plpgsql security invoker set search_path = '' as $$
declare
  v_n int;
begin
  update public.upload_intents set state = 'rejected' where id = p_intent_id and user_id = p_user_id and state = 'pending';
  get diagnostics v_n = row_count;
  return v_n > 0;
end $$;

-- ---------- cleanup ----------

-- Expires abandoned pending intents and returns up to p_limit whose object may now be deleted: not finalized, past
-- url_expires_at + grace (grace >= 5 minutes), object not yet removed, and no document owns that path. Locked rows are
-- skipped, so overlapping cleanups never take the same row. Safe to repeat.
create function public.claim_upload_cleanup(p_limit int default 50, p_grace_seconds int default 900)
returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare
  v_out jsonb;
begin
  if p_limit is null or p_limit not between 1 and 500 or p_grace_seconds is null or p_grace_seconds < 300 then
    raise exception 'claim_upload_cleanup: invalid arguments' using errcode = '22023';
  end if;
  with picked as (
    select i.id from public.upload_intents i
     where i.state <> 'finalized' and i.object_removed_at is null
       and i.url_expires_at < now() - make_interval(secs => p_grace_seconds)
       and not exists (select 1 from public.documents d where d.storage_path = i.storage_path)
     order by i.url_expires_at limit p_limit for update skip locked
  ), marked as (
    update public.upload_intents i set state = case when i.state = 'pending' then 'expired' else i.state end
      from picked where i.id = picked.id
    returning i.id, i.storage_path
  )
  select coalesce(jsonb_agg(jsonb_build_object('id', id, 'storage_path', storage_path)), '[]'::jsonb) into v_out from marked;
  return v_out;
end $$;

-- Records that these objects are gone, and drops intent rows that no longer matter (finalized or removed for over 7 days).
-- Only rows that are not finalized and past their URL lifetime can be marked. Returns how many were marked.
create function public.complete_upload_cleanup(p_ids jsonb)  -- a JSON array of intent ids
returns int
language plpgsql security invoker set search_path = '' as $$
declare
  v_n int;
begin
  update public.upload_intents set object_removed_at = now()
   where id in (select e::uuid from jsonb_array_elements_text(case when jsonb_typeof(p_ids) = 'array' then p_ids else '[]'::jsonb end) e)
     and state <> 'finalized' and object_removed_at is null and url_expires_at < now();
  get diagnostics v_n = row_count;
  delete from public.upload_intents
   where (state = 'finalized' and finalized_at < now() - interval '7 days') or object_removed_at < now() - interval '7 days';
  return v_n;
end $$;

-- Supabase's default privileges grant new functions to anon, authenticated and service_role, so each is revoked by name.
revoke execute on function public.create_upload_intent(uuid, text, bigint, int, int, int) from public, anon, authenticated;
revoke execute on function public.finalize_upload_intent(uuid, uuid, bigint, int, text, jsonb) from public, anon, authenticated;
revoke execute on function public.claim_upload_finalize(uuid, uuid, int) from public, anon, authenticated;
revoke execute on function public.release_upload_finalize(uuid, uuid) from public, anon, authenticated;
revoke execute on function public.reject_upload_intent(uuid, uuid) from public, anon, authenticated;
revoke execute on function public.claim_upload_cleanup(int, int) from public, anon, authenticated;
revoke execute on function public.complete_upload_cleanup(jsonb) from public, anon, authenticated;
grant execute on function public.create_upload_intent(uuid, text, bigint, int, int, int) to service_role;
grant execute on function public.finalize_upload_intent(uuid, uuid, bigint, int, text, jsonb) to service_role;
grant execute on function public.claim_upload_finalize(uuid, uuid, int) to service_role;
grant execute on function public.release_upload_finalize(uuid, uuid) to service_role;
grant execute on function public.reject_upload_intent(uuid, uuid) to service_role;
grant execute on function public.claim_upload_cleanup(int, int) to service_role;
grant execute on function public.complete_upload_cleanup(jsonb) to service_role;

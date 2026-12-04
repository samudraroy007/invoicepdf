-- Direct uploads: content identity. PREPARED, NOT APPLIED. Run ONCE after 20261201000000_direct_uploads.sql (staging first).
--
-- Problem fixed: create_upload_intent reused a pending intent for the same file name and size. Two DIFFERENT PDFs with
-- the same name and size could share one intent, so the second upload hit Storage's "already exists" (409) and the first
-- file's bytes were finalized in its place.
--
-- Now the browser declares the file's SHA-256 with the intent, the intent is reused only for the same name, size AND
-- SHA-256, and finalize (server code) hashes the object it already downloads and refuses it unless that hash matches. The
-- declared hash is only a claim: it chooses the intent, it never vouches for the PDF (finalize still inspects it).
--
-- Also fixed: a browser retry restarts at create_upload_intent. If the first attempt had already been finalized (its
-- reply lost, or the retry followed "already being checked"), the old code made a new intent and a SECOND document and
-- job. A finalized intent for the same name, size and SHA-256 is now reused while its document exists, and the retry is
-- told it is finalized (no new upload URL): the browser skips the upload and finalize returns the existing document. Consequence: uploading the identical file
-- again within the intent's lifetime (about 25 minutes) returns the existing document instead of a copy; after that, or
-- once the document is deleted, it is a new upload as before.
--
-- Intents created before this migration have no hash: they are never reused, and finalize refuses them (the browser's
-- retry then gets a new intent). Nothing else changes: RLS, grants, paths, quota and the finalize/cleanup functions.

alter table public.upload_intents
  add column content_sha256 text check (content_sha256 ~ '^[0-9a-f]{64}$');  -- null only on intents made before this migration

drop function public.create_upload_intent(uuid, text, bigint, int, int, int);

-- Returns {id, document_id, storage_path, expires_at, reused, finalized}. A second call for the same file name, size and SHA-256
-- while that intent is still pending (double click, browser retry, page reload) returns the same intent. Refuses with
-- QU001 (too many pending uploads) or QP001 (monthly page limit). Limits null = not enforced.
create function public.create_upload_intent(p_user_id uuid, p_file_name text, p_size bigint, p_sha256 text, p_ttl_seconds int, p_max_pending int default null, p_max_pages_month int default null)
returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare
  v public.upload_intents;
  v_pending int;
  v_used bigint;
  v_doc uuid := gen_random_uuid();
begin
  if p_user_id is null or p_file_name is null or length(p_file_name) not between 1 and 255
     or p_size is null or p_size not between 1 and 20971520 or p_sha256 is null or p_sha256 !~ '^[0-9a-f]{64}$'
     or p_ttl_seconds is null or p_ttl_seconds not between 60 and 7200 then
    raise exception 'create_upload_intent: invalid arguments' using errcode = '22023';
  end if;
  if p_max_pending < 1 or p_max_pages_month < 1 then
    raise exception 'create_upload_intent: limits must be positive' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('public.create_upload_intent:' || p_user_id::text, 0));

  -- A finalized intent is reused too while its document exists: a retry after the finalize reply was lost (or after
  -- "already being checked") then gets the same document back instead of making a second one. Safe only because the
  -- hash is verified: finalize accepted exactly these bytes for that intent.
  select * into v from public.upload_intents i
   where i.user_id = p_user_id and i.file_name = p_file_name and i.declared_size = p_size
     and i.content_sha256 = p_sha256 and i.expires_at > now() + interval '5 minutes'
     and (i.state = 'pending' or (i.state = 'finalized' and exists (select 1 from public.documents d where d.id = i.document_id)))
   order by i.created_at desc limit 1;
  if found then
    return jsonb_build_object('id', v.id, 'document_id', v.document_id, 'storage_path', v.storage_path, 'expires_at', v.expires_at, 'reused', true, 'finalized', v.state = 'finalized');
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

  insert into public.upload_intents (user_id, document_id, storage_path, file_name, declared_size, content_sha256, expires_at, url_expires_at)
  values (p_user_id, v_doc, p_user_id::text || '/' || v_doc::text || '.pdf', p_file_name, p_size, p_sha256,
          now() + make_interval(secs => p_ttl_seconds), now() + interval '2 hours')
  returning * into v;
  return jsonb_build_object('id', v.id, 'document_id', v.document_id, 'storage_path', v.storage_path, 'expires_at', v.expires_at, 'reused', false, 'finalized', false);
end $$;

revoke execute on function public.create_upload_intent(uuid, text, bigint, text, int, int, int) from public, anon, authenticated;
grant execute on function public.create_upload_intent(uuid, text, bigint, text, int, int, int) to service_role;

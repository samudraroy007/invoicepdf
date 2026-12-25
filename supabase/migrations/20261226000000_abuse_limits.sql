-- Two limits against one account running up the storage or AI bill. Additive; safe to run again.

-- Pages sent for extraction per user and UTC day, whatever came of them. Only today's row is kept.
create table if not exists public.extraction_starts (
  user_id uuid not null references auth.users (id) on delete cascade,
  day date not null,
  pages bigint not null,
  primary key (user_id, day)
);
alter table public.extraction_starts enable row level security;  -- no policies: server-only
revoke all on table public.extraction_starts from public, anon, authenticated;
grant select, insert, update, delete on table public.extraction_starts to service_role;

-- As in 20261210000000_bank_statements.sql, plus the daily limit: three times the monthly allowance (QD001).
create or replace function public.enqueue_extraction_job(p_user_id uuid, p_document_id uuid, p_max_queued int default null, p_max_pages_month int default null)
returns uuid
language plpgsql security invoker set search_path = '' as $$
declare
  v_id uuid;
  v_pages int;
  v_used bigint;
  v_kind text;
begin
  if p_user_id is null or p_document_id is null then
    raise exception 'enqueue_extraction_job: user and document are required' using errcode = '22004';
  end if;
  if p_max_queued < 1 or p_max_pages_month < 1 then
    raise exception 'enqueue_extraction_job: limits must be positive' using errcode = '22023';
  end if;
  if p_max_queued is not null or p_max_pages_month is not null then
    perform pg_advisory_xact_lock(hashtextextended('public.enqueue_extraction_job:' || p_user_id::text, 0));
  end if;
  select d.pages, d.kind into v_pages, v_kind from public.documents d
   where d.id = p_document_id and d.user_id = p_user_id and d.status = 'queued'
     for update;
  if not found then
    return null;
  end if;
  select j.id into v_id from public.extraction_jobs j
   where j.document_id = p_document_id and j.user_id = p_user_id and j.status in ('queued', 'running');
  if found then
    return v_id;
  end if;
  if p_max_queued is not null and (select count(*) from public.extraction_jobs j
                                    where j.user_id = p_user_id and j.status in ('queued', 'running')) >= p_max_queued then
    raise exception 'enqueue_extraction_job: queue limit reached' using errcode = 'QF001';
  end if;
  if p_max_pages_month is not null then
    select coalesce((select sum(u.pages) from public.usage_records u
                      where u.user_id = p_user_id and u.period_start = (date_trunc('month', now() at time zone 'utc'))::date), 0)
         + coalesce((select sum(d.pages) from public.extraction_jobs j join public.documents d on d.id = j.document_id
                      where j.user_id = p_user_id and j.status in ('queued', 'running')), 0)
      into v_used;
    if v_used + v_pages > p_max_pages_month then
      raise exception 'enqueue_extraction_job: monthly page limit reached' using errcode = 'QP001';
    end if;
  end if;
  -- Unbilled work is still paid for: a file that never reads, or one deleted while it is being read, records no usage.
  if p_max_pages_month is not null then
    insert into public.extraction_starts as s (user_id, day, pages) values (p_user_id, (now() at time zone 'utc')::date, v_pages)
    on conflict (user_id, day) do update set pages = s.pages + excluded.pages
    returning s.pages into v_used;
    if v_used > 3 * p_max_pages_month::bigint then
      raise exception 'enqueue_extraction_job: daily limit reached' using errcode = 'QD001';
    end if;
    delete from public.extraction_starts s where s.user_id = p_user_id and s.day < (now() at time zone 'utc')::date;
  end if;
  insert into public.extraction_jobs (user_id, document_id, kind) values (p_user_id, p_document_id, v_kind)
  on conflict (document_id) where status in ('queued', 'running') do nothing
  returning id into v_id;
  return v_id;
end $$;

-- Bytes this user stored this UTC month and still has, plus direct uploads whose signed URL can still write a file.
create or replace function public.uploaded_bytes(p_user_id uuid) returns bigint
language sql stable security invoker set search_path = '' as $$
  select (coalesce((select sum(d.size_bytes) from public.documents d
                     where d.user_id = p_user_id and d.created_at >= date_trunc('month', now() at time zone 'utc') at time zone 'utc'), 0)
        + coalesce((select sum(i.declared_size) from public.upload_intents i
                     where i.user_id = p_user_id and i.state <> 'finalized' and i.object_removed_at is null and i.url_expires_at > now()), 0))::bigint
$$;
revoke execute on function public.uploaded_bytes(uuid) from public, anon, authenticated;
grant execute on function public.uploaded_bytes(uuid) to service_role;

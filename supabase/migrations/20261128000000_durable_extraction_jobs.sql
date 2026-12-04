-- Phase B: durable background extraction on public.extraction_jobs. PREPARED, NOT APPLIED. Review, then run.
--
-- Changes outside the new functions:
--   * The unused two-argument claim_extraction_job(text, text) (lease = timeout_seconds, no heartbeat, no fencing; no
--     application code ever called it) is replaced by a three-argument version.
--   * extraction_jobs becomes server-only: the browser roles lose SELECT and the "read own" policy goes. last_error
--     (provider error text), locked_by (worker ids), model and cost_usd are internal; no customer-facing feature reads
--     this table (document status polling reads public.documents). service_role keeps its grants from 20261127000000.
-- Schema changes: two new columns, extraction_jobs.last_claimed_at and extraction_jobs.rate_limit_hits, a new table
-- provider_cooldowns, and three new indexes (extraction_jobs_user_live_idx, extraction_jobs_user_due_idx,
-- extraction_jobs_user_claimed_idx; see "Fair scheduling"). No constraint is changed. extraction_jobs_queued_idx (kind, run_after), which only the old global-FIFO claim used, is
-- replaced by the per-customer index.
--
-- Lease model
--   * A claim sets status 'running', attempts + 1, locked_by = the worker's per-run id, locked_until = now() + lease.
--     (locked_by, attempts) is the lease's fencing token: a later claim of the same job always changes attempts.
--   * renew / fail / complete act only while that exact token holds AND locked_until > now(). A worker whose lease
--     expired (even if nobody reclaimed it yet) or was reclaimed can no longer change the job or its document.
--   * complete_extraction_job saves the result (save_document_state) and marks the job succeeded in one transaction,
--     so a result is never saved without its job completing, or the other way round. It also requires the document
--     to still be 'processing' at the expected version, so a stale worker never overwrites a changed document.
--
-- Concurrency cap: claim_extraction_job hands out a job only while fewer than 2 jobs hold a live lease (status
-- 'running' and locked_until in the future), serialized by a transaction-level advisory lock (see the function).
--
-- Fair scheduling (so one customer's batch can't hold both slots while another customer waits):
--   * Among customers with due work, the next job goes to the one with the FEWEST live leases, then (tie) the one whose
--     last claim is OLDEST (never claimed = oldest), then the one whose oldest due job is oldest. Within a customer it
--     is still FIFO (run_after, created_at). A customer holding a lease is passed over while any other customer has due
--     work (so it holds at most 1 of the 2 slots then); alone, a customer may use both.
--   * "Last claim" is extraction_jobs.last_claimed_at, set on EVERY successful claim (first claim, retry, expired-lease
--     recovery). started_at keeps the FIRST claim only. Existing rows have last_claimed_at backfilled from started_at.
--   * Customers are known only through extraction_jobs: deleting a customer's documents deletes their jobs and so their
--     claim history (they then look never-served: at worst one early turn).
--
-- Provider rate limits: a 429 from the AI provider is not the job's fault. rate_limit_extraction_job puts the job back
-- in the queue WITHOUT consuming an attempt (attempts - 1; at most 20 times per job, then it fails like any error) and
-- records a shared cooldown in provider_cooldowns (the provider's own Retry-After when it sent one). While a cooldown
-- is active claim_extraction_job hands out nothing, so no worker slot is occupied waiting, and claims resume by
-- themselves once it has passed. No provider limit is assumed anywhere: only what the provider tells us is used.
--
-- Usage and queue protection (both OFF unless the caller passes limits; the application reads them from configuration):
--   * enqueue_extraction_job(.., p_max_queued, p_max_pages_month) refuses a NEW job past the customer's live-job count
--     (error QF001) or their month's pages (used + pending + this document, error QP001), serialized per customer by an
--     advisory lock, so concurrent uploads can't both pass the check. No plan, price or limit value lives in the database.
--   * complete_extraction_job writes one usage_records row per job that produced a result (unique job_id, so retries and
--     lost replies never double-count; a failed or empty result is not billable).
--
-- Lock order: ADVISORY (claim: the global one; enqueue with limits: the customer's, before any row lock; first), THEN DOCUMENT ROW, THEN JOB ROW, everywhere.
--   Deleting a document locks it, then ON DELETE CASCADE locks and deletes its job (and invoice, line items). Every
--   function here that touches both rows locks the document first, then the job, so no transaction ever holds a job
--   lock while waiting for that job's document:
--     enqueue   (customer advisory lock if limits are set), document FOR UPDATE, then inserts the job (a concurrent delete waits, or the insert's FK check fails).
--     claim     document FOR UPDATE SKIP LOCKED, then job FOR UPDATE SKIP LOCKED: it never waits on either, so a
--               document being deleted or saved is simply skipped this round.
--     fail      reads the job's document id (immutable) unlocked, locks the document, then locks and re-checks the job.
--     complete  locks the document, then the job, then save_document_state (same document lock, then invoice rows).
--     rate_limit  as fail, then the provider_cooldowns row last (nothing locks it before a document or job).
--     renew     job row only; it never waits on a document, so it can't take part in a cycle.
--   Remaining 40P01 risk: two bulk deletes of overlapping documents in different orders (same owner). The repository
--   maps 40P01 to a "conflict" RepoError; the delete route answers 409 "try again".
--
-- SECURITY INVOKER throughout: every function runs with the caller's (service_role's) existing grants from
-- 20261127000000 / 20261127010000 and adds no privileges. Nothing here needs SECURITY DEFINER. search_path is ''.
-- service_role bypasses RLS, so each function filters by the ids it was given and checks owner and lease itself.
--
-- SINGLE-USE, ALL OR NOTHING. Run it once, as a whole, in the Supabase SQL Editor. It is wrapped in one transaction, so
-- any error rolls back every change (nothing is half-applied) and the lock/statement timeouts below make it fail fast
-- instead of queueing behind or blocking live traffic. It is deliberately NOT idempotent: it uses plain CREATE TABLE /
-- CREATE FUNCTION / CREATE INDEX, so running it a second time fails on the first existing object and rolls back. Read the
-- error, do not edit statements away to make it pass. Nothing in it needs to run outside a transaction.

begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

drop function if exists public.claim_extraction_job(text, text);

-- ---------- extraction_jobs: server-only ----------

drop policy if exists "read own" on public.extraction_jobs;
revoke all on table public.extraction_jobs from public, anon, authenticated;

-- ---------- fair scheduling: last_claimed_at and its indexes ----------

-- When the job was last leased (every claim sets it); started_at stays the first claim. NULL = never claimed.
alter table public.extraction_jobs add column if not exists last_claimed_at timestamptz;
update public.extraction_jobs set last_claimed_at = started_at where last_claimed_at is null and started_at is not null;

-- How many times a job was sent back by a provider rate limit (bounded in rate_limit_extraction_job).
alter table public.extraction_jobs add column if not exists rate_limit_hits int not null default 0;

-- Shared provider cooldown: claims pause while any row's `until` is in the future. Server-only.
create table public.provider_cooldowns (
  provider text primary key check (length(provider) between 1 and 100),
  until timestamptz not null
);
alter table public.provider_cooldowns enable row level security;
revoke all on table public.provider_cooldowns from public, anon, authenticated;
grant select, insert, update on table public.provider_cooldowns to service_role;

-- A customer's live jobs (queue-depth limit) without reading their finished history.
create index extraction_jobs_user_live_idx on public.extraction_jobs (user_id) where status in ('queued', 'running');

-- A customer's oldest due queued job, and the loose scan over customers with queued work.
create index extraction_jobs_user_due_idx on public.extraction_jobs (kind, user_id, run_after, created_at) where status = 'queued';
-- A customer's most recent claim: max(last_claimed_at) is one backward index probe.
create index extraction_jobs_user_claimed_idx on public.extraction_jobs (user_id, last_claimed_at) where last_claimed_at is not null;
-- Superseded: claims no longer order the whole queue by (kind, run_after). Live leases use extraction_jobs_lease_idx.
drop index if exists public.extraction_jobs_queued_idx;

-- ---------- enqueue: one live job per queued document ----------

-- Returns the document's live job id (new or existing), or null when the owner has no such queued invoice document.
-- The document lock serializes enqueues of one document and makes a concurrent delete wait (or this insert's FK fail).
-- Limits (null = not enforced): p_max_queued = live (queued or running) jobs a customer may have; p_max_pages_month =
-- pages this UTC month: recorded usage + the pages of live jobs + this document. Only a NEW job is checked, so enqueuing
-- a document that already has a live job stays idempotent.
create function public.enqueue_extraction_job(p_user_id uuid, p_document_id uuid, p_max_queued int default null, p_max_pages_month int default null)
returns uuid
language plpgsql security invoker set search_path = '' as $$
declare
  v_id uuid;
  v_pages int;
  v_used bigint;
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
  select d.pages into v_pages from public.documents d
   where d.id = p_document_id and d.user_id = p_user_id and d.kind = 'invoice' and d.status = 'queued'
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
  insert into public.extraction_jobs (user_id, document_id, kind) values (p_user_id, p_document_id, 'invoice')
  on conflict (document_id) where status in ('queued', 'running') do nothing
  returning id into v_id;
  return v_id;
end $$;

-- ---------- claim: lease the next due job, fairly ----------

-- First fails jobs whose last allowed attempt's lease expired (their worker died), and their documents. Then leases
-- the next due job (queued with run_after <= now, or running with an expired lease = crash recovery) of the customer
-- chosen by the fairness rule in the header. The candidate is found without row locks, then locked document first, job
-- second, both SKIP LOCKED: several workers claim in parallel without waiting on or double-claiming a row. If the
-- chosen candidate is locked (or changed), that job is skipped and its customer drops behind every other customer for
-- the rest of this claim, so one busy row never blocks another customer; only when nobody else can be served does the
-- same customer's next job go (the usual SKIP LOCKED behaviour).
-- The claimed job's document becomes 'processing'; a job whose document is no longer queued/processing (changed outside
-- the queue) is cancelled instead of run, so it can never overwrite that document.
create function public.claim_extraction_job(p_worker text, p_kind text, p_lease_seconds int)
returns setof public.extraction_jobs
language plpgsql security invoker set search_path = '' as $$
declare
  v public.extraction_jobs;
  c record;
  v_now timestamptz;
  v_tried uuid[] := '{}'; -- jobs skipped this claim (locked or changed)
  v_aside uuid[] := '{}'; -- their customers: served after every other customer
begin
  if p_worker is null or length(p_worker) not between 1 and 200 or p_kind is null
     or p_lease_seconds is null or p_lease_seconds not between 30 and 900 then
    raise exception 'claim_extraction_job: invalid arguments' using errcode = '22023';
  end if;

  -- Global cap: at most 2 jobs with a live lease. Row locks can't enforce it (two claims lock DIFFERENT rows and each
  -- would count 1 active), so every claim first takes one transaction-level advisory lock, held to commit. Everything
  -- below runs in statements that start after the lock, so they see every earlier claim's commit (READ COMMITTED).
  -- Deadlock-free: this is the first lock a claim takes (before any row lock), no other function takes it, and a
  -- claim never waits on a row (SKIP LOCKED), so nothing holding the advisory lock can wait on anyone who waits for it.
  perform pg_advisory_xact_lock(hashtextextended('public.claim_extraction_job', 0));

  -- now() is the START of this transaction, which can be earlier than a claim that waited for the lock ahead of us and
  -- already committed. clock_timestamp() read after the lock is later than every earlier claim's, so last_claimed_at
  -- and lease expiry never go backwards between claims. One value is used throughout, so the rules stay consistent.
  v_now := clock_timestamp();

  for c in
    select j.id, j.document_id, j.user_id from public.extraction_jobs j
     where j.kind = p_kind and j.status = 'running' and j.locked_until < v_now and j.attempts >= j.max_attempts
     limit 100
  loop
    perform 1 from public.documents d where d.id = c.document_id and d.user_id = c.user_id for update skip locked;
    continue when not found; -- busy or being deleted: the next claim retries it
    update public.extraction_jobs j
       set status = 'failed', last_error = 'lease expired on the last attempt', finished_at = v_now,
           locked_by = null, locked_until = null
     where j.id = (select x.id from public.extraction_jobs x
                    where x.id = c.id and x.status = 'running' and x.locked_until < v_now and x.attempts >= x.max_attempts
                      for update skip locked);
    continue when not found;
    update public.documents d
       set status = 'failed', error = 'Processing timed out. Click Reprocess to try again.'
     where d.id = c.document_id and d.user_id = c.user_id and d.status in ('queued', 'processing');
  end loop;

  -- Provider cooldown (a 429 recorded by rate_limit_extraction_job): lease nothing until it has passed. Jobs stay queued.
  if exists (select 1 from public.provider_cooldowns pc where pc.until > v_now) then
    return;
  end if;

  -- Expired leases (crashed or stalled workers) don't count, so they never block the queue. All kinds count.
  if (select count(*) from public.extraction_jobs j where j.status = 'running' and j.locked_until > v_now) >= 2 then
    return;
  end if;

  -- Bounded: each pass either returns or skips one candidate job (a cancelled job is no longer due either).
  for i in 1..20 loop
    with due as (  -- customers with due work of this kind (a locked job is still due work); one index branch per status
      select d.user_id from public.extraction_jobs d
       where d.status = 'queued' and d.kind = p_kind and d.attempts < d.max_attempts and d.run_after <= v_now
      union
      select d.user_id from public.extraction_jobs d
       where d.status = 'running' and d.kind = p_kind and d.attempts < d.max_attempts and d.locked_until < v_now
    ), live as (   -- valid live leases per customer, all kinds (extraction_jobs_lease_idx: only live rows are read)
      select r.user_id, count(*) as n from public.extraction_jobs r
       where r.status = 'running' and r.locked_until > v_now group by r.user_id
    )
    select x.id, x.document_id, x.user_id into c
      from due u
      left join live on live.user_id = u.user_id
      cross join lateral (select max(s.last_claimed_at) as at from public.extraction_jobs s
                           where s.user_id = u.user_id and s.last_claimed_at is not null) last
      cross join lateral (  -- the customer's oldest due job: first row of each status branch, then the older of the two
        select z.id, z.document_id, z.user_id, z.run_after, z.created_at from (
          (select y.id, y.document_id, y.user_id, y.run_after, y.created_at from public.extraction_jobs y
            where y.status = 'queued' and y.kind = p_kind and y.user_id = u.user_id and y.run_after <= v_now
              and y.attempts < y.max_attempts and y.id <> all (v_tried)
            order by y.run_after, y.created_at limit 1)
          union all
          (select y.id, y.document_id, y.user_id, y.run_after, y.created_at from public.extraction_jobs y
            where y.status = 'running' and y.kind = p_kind and y.user_id = u.user_id and y.locked_until < v_now
              and y.attempts < y.max_attempts and y.id <> all (v_tried)
            order by y.run_after, y.created_at limit 1)
        ) z order by z.run_after, z.created_at limit 1) x
     where coalesce(live.n, 0) = 0 or (select count(*) from due) = 1 -- holders wait while others have work; alone: both slots
     order by u.user_id = any (v_aside), coalesce(live.n, 0), last.at nulls first, x.run_after, x.created_at, x.user_id
     limit 1;
    if not found then
      return;
    end if;

    perform 1 from public.documents d where d.id = c.document_id and d.user_id = c.user_id for update skip locked;
    if not found then -- deleted, or another transaction holds it
      v_tried := v_tried || c.id;
      v_aside := v_aside || c.user_id;
      continue;
    end if;

    update public.extraction_jobs j
       set status = 'running', attempts = j.attempts + 1, locked_by = p_worker,
           locked_until = v_now + make_interval(secs => p_lease_seconds),
           started_at = coalesce(j.started_at, v_now), last_claimed_at = v_now
     where j.id = (select x.id from public.extraction_jobs x
                    where x.id = c.id and x.attempts < x.max_attempts
                      and ((x.status = 'queued' and x.run_after <= v_now) or (x.status = 'running' and x.locked_until < v_now))
                      for update skip locked)
    returning j.* into v;
    if not found then -- claimed or changed meanwhile
      v_tried := v_tried || c.id;
      v_aside := v_aside || c.user_id;
      continue;
    end if;

    update public.documents d set status = 'processing', error = null
     where d.id = v.document_id and d.user_id = v.user_id and d.status in ('queued', 'processing');
    if found then
      return next v;
      return;
    end if;

    update public.extraction_jobs j
       set status = 'cancelled', finished_at = v_now, locked_by = null, locked_until = null,
           last_error = 'document was not awaiting extraction'
     where j.id = v.id;
  end loop;
end $$;

-- ---------- renew: heartbeat ----------

-- True when the caller still holds the lease and it was extended; false when it was lost (expired, reclaimed, the job
-- finished, or the document and so the job were deleted). Locks the job row only.
create function public.renew_extraction_lease(p_job_id uuid, p_worker text, p_attempt int, p_lease_seconds int)
returns boolean
language plpgsql security invoker set search_path = '' as $$
begin
  if p_lease_seconds is null or p_lease_seconds not between 30 and 900 then
    raise exception 'renew_extraction_lease: invalid lease' using errcode = '22023';
  end if;
  update public.extraction_jobs j
     set locked_until = now() + make_interval(secs => p_lease_seconds)
   where j.id = p_job_id and j.status = 'running' and j.locked_by = p_worker and j.attempts = p_attempt
     and j.locked_until > now();
  return found;
end $$;

-- ---------- fail: retry later, or fail for good ----------

-- 'retrying': p_retry and attempts left; the job is queued again at now() + p_retry_delay_seconds and its document
--             shows 'queued'.
-- 'failed':   otherwise; the job is failed and its document gets p_document_error (a fixed customer-facing text).
-- 'lease_lost': the caller no longer holds the lease (or the document and its job are gone); nothing changed.
-- p_last_error is the server-side error class/message for operators (never document contents), capped at 500 chars.
create function public.fail_extraction_job(
  p_job_id uuid, p_worker text, p_attempt int, p_retry boolean, p_retry_delay_seconds int,
  p_last_error text, p_document_error text)
returns text
language plpgsql security invoker set search_path = '' as $$
declare
  v public.extraction_jobs;
  v_doc uuid;
  v_user uuid;
begin
  if p_retry is null or p_retry_delay_seconds is null or p_retry_delay_seconds not between 0 and 3600
     or p_document_error is null or length(p_document_error) not between 1 and 500 then
    raise exception 'fail_extraction_job: invalid arguments' using errcode = '22023';
  end if;
  -- document_id/user_id of a job never change, so this unlocked read only finds which document to lock first.
  select j.document_id, j.user_id into v_doc, v_user from public.extraction_jobs j where j.id = p_job_id;
  if not found then
    return 'lease_lost';
  end if;
  perform 1 from public.documents d where d.id = v_doc and d.user_id = v_user for update;
  if not found then
    return 'lease_lost'; -- deleted, and its job with it
  end if;
  select * into v from public.extraction_jobs j
   where j.id = p_job_id and j.status = 'running' and j.locked_by = p_worker and j.attempts = p_attempt
     and j.locked_until > now()
     for update;
  if not found then
    return 'lease_lost';
  end if;

  if p_retry and v.attempts < v.max_attempts then
    update public.extraction_jobs j
       set status = 'queued', run_after = now() + make_interval(secs => p_retry_delay_seconds),
           locked_by = null, locked_until = null, last_error = left(p_last_error, 500)
     where j.id = v.id;
    update public.documents d set status = 'queued', error = null
     where d.id = v.document_id and d.user_id = v.user_id and d.status = 'processing';
    return 'retrying';
  end if;

  update public.extraction_jobs j
     set status = 'failed', finished_at = now(), locked_by = null, locked_until = null, last_error = left(p_last_error, 500)
   where j.id = v.id;
  update public.documents d set status = 'failed', error = p_document_error
   where d.id = v.document_id and d.user_id = v.user_id and d.status = 'processing';
  return 'failed';
end $$;

-- ---------- rate limited: requeue without using an attempt, and pause claims ----------

-- 'rate_limited': the job is queued again at the end of the cooldown with its attempt given back, its document shows
--                 'queued', and provider_cooldowns holds the later of the existing and the new end.
-- After 20 rate limits of one job it is handled exactly as fail_extraction_job(p_retry => true) (attempt consumed;
-- 'retrying', or 'failed' on the last), so a provider that never recovers can't requeue a job forever.
-- 'lease_lost': as fail_extraction_job. Same lock order (document, job), the cooldown row last.
create function public.rate_limit_extraction_job(
  p_job_id uuid, p_worker text, p_attempt int, p_cooldown_seconds int, p_last_error text, p_document_error text)
returns text
language plpgsql security invoker set search_path = '' as $$
declare
  v public.extraction_jobs;
  v_doc uuid;
  v_user uuid;
  v_until timestamptz;
begin
  if p_cooldown_seconds is null or p_cooldown_seconds not between 1 and 3600
     or p_document_error is null or length(p_document_error) not between 1 and 500 then
    raise exception 'rate_limit_extraction_job: invalid arguments' using errcode = '22023';
  end if;
  select j.document_id, j.user_id into v_doc, v_user from public.extraction_jobs j where j.id = p_job_id;
  if not found then
    return 'lease_lost';
  end if;
  perform 1 from public.documents d where d.id = v_doc and d.user_id = v_user for update;
  if not found then
    return 'lease_lost';
  end if;
  select * into v from public.extraction_jobs j
   where j.id = p_job_id and j.status = 'running' and j.locked_by = p_worker and j.attempts = p_attempt
     and j.locked_until > now()
     for update;
  if not found then
    return 'lease_lost';
  end if;

  v_until := now() + make_interval(secs => p_cooldown_seconds);
  insert into public.provider_cooldowns (provider, until) values ('extraction', v_until)
  on conflict (provider) do update set until = greatest(public.provider_cooldowns.until, excluded.until);

  if v.rate_limit_hits >= 20 then
    return public.fail_extraction_job(p_job_id, p_worker, p_attempt, true, p_cooldown_seconds, p_last_error, p_document_error);
  end if;
  update public.extraction_jobs j
     set status = 'queued', run_after = v_until, attempts = greatest(j.attempts - 1, 0), rate_limit_hits = j.rate_limit_hits + 1,
         locked_by = null, locked_until = null, last_error = left(p_last_error, 500)
   where j.id = v.id;
  update public.documents d set status = 'queued', error = null
   where d.id = v.document_id and d.user_id = v.user_id and d.status = 'processing';
  return 'rate_limited';
end $$;

-- ---------- complete: save the result and finish the job, all or nothing ----------

-- Outcomes:
--   'saved'             result saved and job succeeded (one transaction).
--   'lease_lost'        the document is gone / not this owner's, or the caller's lease (worker, attempt, expiry, and
--                       this job belonging to p_user_id and p_document_id) no longer holds. Nothing changed.
--   'document_changed'  the lease holds but the document is no longer 'processing' (reviewed, failed, reset outside
--                       the queue). Nothing is saved; the job is cancelled so it never runs again.
--   'version_conflict'  still 'processing' but at another version than expected; nothing saved, the job stays running
--                       so the worker can re-read and retry while it holds the lease. current_version = stored one.
-- Checks run in that order, after locking the document and then the job. Any error rolls back every change.
create function public.complete_extraction_job(
  p_job_id uuid,
  p_worker text,
  p_attempt int,
  p_user_id uuid,
  p_document_id uuid,
  p_expected_version bigint,
  p_status text,
  p_extractor text,
  p_error text,
  p_issues jsonb,
  p_quality jsonb,
  p_invoice jsonb,
  p_line_items jsonb,
  out outcome text,
  out current_version bigint
)
language plpgsql security invoker set search_path = '' as $$
declare
  v_status text;
  v_version bigint;
begin
  -- A finished job must leave its document in a settled state, never queued/processing.
  if p_status is null or p_status not in ('needs_review', 'ready', 'failed') then
    raise exception 'complete_extraction_job: invalid status' using errcode = '22023';
  end if;
  if p_job_id is null or p_user_id is null or p_document_id is null or p_expected_version is null then
    raise exception 'complete_extraction_job: job, user, document and expected version are required' using errcode = '22004';
  end if;

  select d.status, d.version into v_status, v_version from public.documents d
   where d.id = p_document_id and d.user_id = p_user_id and d.kind = 'invoice'
     for update;
  if not found then
    outcome := 'lease_lost';
    return;
  end if;
  perform 1 from public.extraction_jobs j
   where j.id = p_job_id and j.user_id = p_user_id and j.document_id = p_document_id and j.status = 'running'
     and j.locked_by = p_worker and j.attempts = p_attempt and j.locked_until > now()
     for update;
  if not found then
    outcome := 'lease_lost';
    return;
  end if;
  if v_status <> 'processing' then
    update public.extraction_jobs j
       set status = 'cancelled', finished_at = now(), locked_by = null, locked_until = null,
           last_error = 'document changed during extraction'
     where j.id = p_job_id;
    outcome := 'document_changed';
    return;
  end if;
  if v_version <> p_expected_version then
    outcome := 'version_conflict';
    current_version := v_version;
    return;
  end if;

  select s.outcome, s.current_version into outcome, current_version
    from public.save_document_state(p_user_id, p_document_id, p_expected_version, p_status, p_extractor, p_error,
                                    p_issues, p_quality, p_invoice, p_line_items) s;
  if outcome = 'saved' then
    update public.extraction_jobs j
       set status = 'succeeded', finished_at = now(), locked_by = null, locked_until = null, last_error = null
     where j.id = p_job_id;
    -- One billable row per job that produced a result (nothing read = 'failed' is not billed); the unique job_id makes
    -- a repeated completion harmless. Same transaction: a result is never saved without its usage, or the reverse.
    if p_status <> 'failed' then
      insert into public.usage_records (user_id, document_id, job_id, kind, pages, period_start)
      select p_user_id, p_document_id, p_job_id, 'invoice', d.pages, (date_trunc('month', now() at time zone 'utc'))::date
        from public.documents d where d.id = p_document_id
      on conflict (job_id) do nothing;
    end if;
  end if;
end $$;

-- ---------- privileges ----------

-- Server-only. Supabase's default privileges grant new functions to anon, authenticated and service_role, so each
-- is revoked by name, not just from PUBLIC.
revoke execute on function public.enqueue_extraction_job(uuid, uuid, int, int) from public, anon, authenticated;
revoke execute on function public.claim_extraction_job(text, text, int) from public, anon, authenticated;
revoke execute on function public.renew_extraction_lease(uuid, text, int, int) from public, anon, authenticated;
revoke execute on function public.fail_extraction_job(uuid, text, int, boolean, int, text, text) from public, anon, authenticated;
revoke execute on function public.rate_limit_extraction_job(uuid, text, int, int, text, text) from public, anon, authenticated;
revoke execute on function public.complete_extraction_job(uuid, text, int, uuid, uuid, bigint, text, text, text, jsonb, jsonb, jsonb, jsonb)
  from public, anon, authenticated;

grant execute on function public.enqueue_extraction_job(uuid, uuid, int, int) to service_role;
grant execute on function public.claim_extraction_job(text, text, int) to service_role;
grant execute on function public.renew_extraction_lease(uuid, text, int, int) to service_role;
grant execute on function public.fail_extraction_job(uuid, text, int, boolean, int, text, text) to service_role;
grant execute on function public.rate_limit_extraction_job(uuid, text, int, int, text, text) to service_role;
grant execute on function public.complete_extraction_job(uuid, text, int, uuid, uuid, bigint, text, text, text, jsonb, jsonb, jsonb, jsonb)
  to service_role;

commit;

-- Ten bills at once instead of two. Safe to run again. Keep the number equal to MAX_ACTIVE_WORKERS (lib/dispatch.ts).
-- Same claim function as 20261128000000_durable_extraction_jobs.sql, with two changes: the cap, and a customer holding a
-- lease is no longer skipped while another has work. With two slots that rule kept one free for others; with ten it
-- would leave eight idle whenever two customers had batches. The order below still serves whoever holds the fewest first.

create or replace function public.claim_extraction_job(p_worker text, p_kind text, p_lease_seconds int)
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

  -- Global cap: at most 10 jobs with a live lease. Row locks can't enforce it (two claims lock DIFFERENT rows and each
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
  if (select count(*) from public.extraction_jobs j where j.status = 'running' and j.locked_until > v_now) >= 10 then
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

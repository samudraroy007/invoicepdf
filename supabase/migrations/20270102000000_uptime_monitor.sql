-- Uptime monitor: this database asks the customer site's /internal/health every 5 minutes (every minute while it fails)
-- and posts to Discord when the site goes down and when it is back. It runs here, not in the site or the admin hub, so
-- it still works when either of those is down. It can't report this database being down: nothing would be running.
-- Off until uptime_monitor.url is set (docs/admin-hub.md). pg_net sends requests in the background: each run of
-- uptime_tick() reads the answer to the request the previous one sent.
do $$ begin
  if to_regnamespace('cron') is null then create extension pg_cron; end if;
  if to_regnamespace('net') is null then create extension pg_net with schema extensions; end if;
end $$;

create table public.uptime_monitor (       -- one row: the settings and the current state
  id boolean primary key default true check (id),
  url text check (url like 'https://%'),
  webhook_url text check (webhook_url like 'https://%'),  -- a secret: not readable by the admin hub
  alerts_on boolean generated always as (webhook_url is not null) stored,
  up boolean,                              -- null = not known yet
  failing_since timestamptz,               -- first failed check in a row
  checked_at timestamptz,
  request_id bigint,                       -- check waiting for its answer
  message text,                            -- Discord message not confirmed as delivered yet
  message_id bigint
);
insert into public.uptime_monitor default values;

create table public.uptime_outages (
  id bigint generated always as identity primary key,
  started_at timestamptz not null,
  ended_at timestamptz,
  reason text not null
);

alter table public.uptime_monitor enable row level security;
alter table public.uptime_outages enable row level security;
revoke all on table public.uptime_monitor, public.uptime_outages from anon, authenticated, service_role;
grant select (id, url, alerts_on, up, failing_since, checked_at, message) on table public.uptime_monitor to service_role;
grant select on table public.uptime_outages to service_role;

create function public.uptime_tick() returns void
language plpgsql security invoker set search_path = '' as $$
declare
  m public.uptime_monitor;
  r record;
  why text;
begin
  select * into m from public.uptime_monitor for update;
  if m.url is null then return; end if;

  if m.request_id is not null then
    select status_code, timed_out, error_msg into r from net._http_response where id = m.request_id;
    m.request_id := null;
    m.checked_at := now();
    if coalesce(r.status_code between 200 and 299, false) then
      if m.up is distinct from true then
        update public.uptime_outages set ended_at = now() where ended_at is null;
        m.message := case when m.up is null then '🟢 InvoicePulls uptime monitor is on. The site is up.'
          else format('🟢 InvoicePulls is back up after %s minutes.', greatest(1, round(extract(epoch from now() - m.failing_since) / 60))) end;
        m.message_id := null;
      end if;
      m.up := true;
      m.failing_since := null;
    elsif m.failing_since is null then
      m.failing_since := now();  -- one failure can be a blip: ask again in a minute before alerting
    elsif m.up is distinct from false then
      why := case when r.status_code is not null then 'HTTP ' || r.status_code when r.timed_out then 'no answer in 20 seconds' else coalesce(left(r.error_msg, 200), 'no answer') end;
      insert into public.uptime_outages (started_at, reason) values (m.failing_since, why);
      m.message := format('🔴 InvoicePulls is DOWN (%s): %s', why, m.url);
      m.message_id := null;
      m.up := false;
    end if;
  end if;

  -- 3.5 minutes after the last answer = every 5 minutes, as the answer is read a minute after asking.
  if m.failing_since is not null or m.checked_at is null or m.checked_at < now() - interval '210 seconds' then
    m.request_id := net.http_get(url := m.url, timeout_milliseconds := 20000);
  end if;

  -- Sent again every minute until Discord accepts it.
  if exists (select 1 from net._http_response where id = m.message_id and status_code between 200 and 299) then
    m.message := null;
    m.message_id := null;
  elsif m.message is not null and m.webhook_url is not null then
    m.message_id := net.http_post(url := m.webhook_url, body := jsonb_build_object('content', m.message, 'text', m.message), timeout_milliseconds := 20000);
  end if;

  update public.uptime_monitor set up = m.up, failing_since = m.failing_since, checked_at = m.checked_at,
    request_id = m.request_id, message = m.message, message_id = m.message_id;
end $$;
revoke execute on function public.uptime_tick() from public, anon, authenticated, service_role;

select cron.schedule('uptime', '* * * * *', 'select public.uptime_tick()');
-- pg_cron never clears its own log, and this job adds 1,440 rows a day.
select cron.schedule('cron-log-cleanup', '0 3 * * *', $$delete from cron.job_run_details where end_time < now() - interval '7 days'$$);

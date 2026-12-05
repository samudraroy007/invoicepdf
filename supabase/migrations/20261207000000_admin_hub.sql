-- Admin hub (admin-hub/, hosted on Vercel): who may sign in, what they did, and two read-only reports.
-- Everything here is service_role only: RLS on with no policies, and browser roles get no privileges at all.
-- The hub reads and writes with the service-role key after checking the signed-in user is an active admin with 2FA.

create table public.admin_users (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null unique references auth.users (id) on delete cascade,
  email text not null,
  role text not null default 'admin' check (role in ('admin', 'superadmin')),  -- superadmin can manage admins
  is_active boolean not null default true,
  created_at timestamptz not null default now()
);

create table public.admin_audit_logs (
  id uuid primary key default gen_random_uuid(),
  admin_id uuid references public.admin_users (id) on delete set null,
  action text not null,                  -- e.g. 'admin.login', 'subscription.cancel', 'admin.add'
  target_user_id uuid,                   -- the customer or admin acted on; no FK so entries outlive deleted accounts
  metadata jsonb not null default '{}',  -- ids and statuses only. Never document contents.
  created_at timestamptz not null default now()
);
create index admin_audit_logs_created_idx on public.admin_audit_logs (created_at desc);

alter table public.admin_users enable row level security;
alter table public.admin_audit_logs enable row level security;
revoke all on table public.admin_users, public.admin_audit_logs from anon, authenticated;
grant select, insert, update on table public.admin_users to service_role;
grant select, insert on table public.admin_audit_logs to service_role;
-- The hub lists customers by email; the main app never needed service_role on profiles. Read only.
grant select on table public.profiles to service_role;

-- Dashboard numbers in one round trip (sums in SQL, so PostgREST's row cap can't truncate them). UTC, like billing.
create function public.admin_stats() returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'users', (select count(*) from public.profiles),
    'users_today', (select count(*) from public.profiles where created_at >= date_trunc('day', now() at time zone 'utc') at time zone 'utc'),
    'documents_today', (select count(*) from public.documents where created_at >= date_trunc('day', now() at time zone 'utc') at time zone 'utc'),
    'pages_this_month', (select coalesce(sum(pages), 0) from public.usage_records
                         where period_start = (date_trunc('month', now() at time zone 'utc'))::date),
    'ai_cost_this_month', (select coalesce(sum(cost_usd), 0) from public.extraction_jobs
                           where created_at >= date_trunc('month', now() at time zone 'utc') at time zone 'utc'),
    'jobs_waiting', (select count(*) from public.extraction_jobs where status in ('queued', 'running')),
    'jobs_failed_24h', (select count(*) from public.extraction_jobs where status = 'failed' and updated_at >= now() - interval '24 hours'),
    'live_plans', (select coalesce(jsonb_object_agg(plan, n), '{}') from
                    (select plan, count(*) n from public.subscriptions where status in ('authenticated', 'active', 'pending') group by plan) t)
  );
$$;

-- Customers with their current plan (newest shown status, as the billing page picks it) and pages used this UTC month.
-- p_user: one customer (detail page). p_search: email or name contains.
create function public.admin_list_customers(p_search text default null, p_user uuid default null, p_limit int default 50)
returns table (user_id uuid, email text, full_name text, created_at timestamptz, plan text, plan_status text,
               cancel_at_period_end boolean, pages_this_month bigint, documents bigint)
language sql stable set search_path = '' as $$
  select p.user_id, p.email, p.full_name, p.created_at, s.plan, s.status, s.cancel_at_period_end,
    coalesce((select sum(u.pages) from public.usage_records u
              where u.user_id = p.user_id and u.period_start = (date_trunc('month', now() at time zone 'utc'))::date), 0)::bigint,
    (select count(*) from public.documents d where d.user_id = p.user_id)
  from public.profiles p
  left join lateral (
    select s.plan, s.status, s.cancel_at_period_end from public.subscriptions s
    where s.user_id = p.user_id and s.status in ('authenticated', 'active', 'pending', 'halted', 'paused')
    order by s.created_at desc limit 1
  ) s on true
  where (p_user is null or p.user_id = p_user)
    and (p_search is null or p.email ilike '%' || p_search || '%' or p.full_name ilike '%' || p_search || '%')
  order by p.created_at desc
  limit least(greatest(p_limit, 1), 500);
$$;

revoke execute on function public.admin_stats(), public.admin_list_customers(text, uuid, int) from public, anon, authenticated;
grant execute on function public.admin_stats(), public.admin_list_customers(text, uuid, int) to service_role;

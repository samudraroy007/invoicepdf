-- Admin hub: new customers per week at each step, from rows the app already keeps. Additive; safe to run again.
-- Each customer counts once per column, in the UTC week (from Monday) of their first time. Deleted accounts are not counted.
-- First upload: documents are deleted after a few days, so upload links and usage records, which outlive them, count too.
-- First export: only a customer's newest 200 exports are kept, so someone past 200 moves to a later week.
-- Paid: the first checkout that really started a paid period; plans given by an admin don't count.
create or replace function public.admin_weekly(p_weeks int default 12)
returns table (week date, signups bigint, first_uploads bigint, first_exports bigint, paid bigint)
language sql stable security invoker set search_path = '' as $$
  with first_times as (
    select 'signup' as step, p.created_at as at from public.profiles p
    union all
    select 'upload', min(u.at) from (
      select d.user_id, d.created_at as at from public.documents d
      union all select i.user_id, i.finalized_at from public.upload_intents i where i.state = 'finalized'
      union all select r.user_id, r.created_at from public.usage_records r) u group by u.user_id
    union all
    select 'export', min(e.created_at) from public.exports e group by e.user_id
    union all
    select 'paid', min(s.created_at) from public.subscriptions s
     where s.current_period_start is not null and s.provider_plan_id <> 'admin' group by s.user_id
  ), counted as (
    select date_trunc('week', f.at at time zone 'utc')::date as week, f.step from first_times f
  )
  select w::date, count(*) filter (where c.step = 'signup'), count(*) filter (where c.step = 'upload'),
         count(*) filter (where c.step = 'export'), count(*) filter (where c.step = 'paid')
    from generate_series(date_trunc('week', now() at time zone 'utc') - make_interval(weeks => least(greatest(p_weeks, 1), 104) - 1),
                         date_trunc('week', now() at time zone 'utc'), interval '1 week') w
    left join counted c on c.week = w::date
   group by w order by w desc
$$;
revoke execute on function public.admin_weekly(int) from public, anon, authenticated;
grant execute on function public.admin_weekly(int) to service_role;

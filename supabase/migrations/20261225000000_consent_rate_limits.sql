-- Consent and abuse limits. Additive.

-- When each person accepted the Terms and confirmed they are 18 or older, and which version. Written by the server only
-- (browser roles may still update nothing but full_name).
alter table public.profiles add column terms_version text check (length(terms_version) <= 100);
alter table public.profiles add column terms_accepted_at timestamptz;
grant update (terms_version, terms_accepted_at) on public.profiles to service_role;

-- A team invitation does nothing until the invited person accepts it. Before this, adding someone's email silently sent
-- their next uploads to the inviter's workspace. Existing members accept once too: nobody ever asked them.
alter table public.team_members add column accepted_at timestamptz;
grant update (accepted_at) on public.team_members to service_role;

-- Request counters per minute. bucket is a user id or a keyed hash of an IP address, never the address itself.
create table public.rate_limits (
  bucket text not null check (length(bucket) <= 200),
  window_start timestamptz not null,
  hits int not null default 1,
  primary key (bucket, window_start)
);
create index rate_limits_window_idx on public.rate_limits (window_start);
alter table public.rate_limits enable row level security;  -- no policies: only the function below touches it
revoke all on table public.rate_limits from public, anon, authenticated, service_role;

-- Counts one request and returns how many this bucket has made in the current minute. Old rows go as new ones arrive.
create function public.hit_rate_limit(p_bucket text) returns int
language plpgsql security definer set search_path = '' as $$
declare
  v_window timestamptz := date_trunc('minute', clock_timestamp());
  v_hits int;
begin
  insert into public.rate_limits as r (bucket, window_start) values (p_bucket, v_window)
  on conflict (bucket, window_start) do update set hits = r.hits + 1
  returning r.hits into v_hits;
  if v_hits = 1 then
    delete from public.rate_limits where ctid in (
      select ctid from public.rate_limits where window_start < v_window - interval '5 minutes' limit 100 for update skip locked);
  end if;
  return v_hits;
end $$;
revoke execute on function public.hit_rate_limit(text) from public, anon, authenticated;
grant execute on function public.hit_rate_limit(text) to service_role;

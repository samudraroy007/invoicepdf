-- Page top-ups, API keys and the shorter free retention. Same access model as every table here: RLS on, browsers read
-- only their own rows, writes by the server (service_role).

-- Free accounts keep documents 3 days (lib/retention.ts RETENTION_DAYS); paid plans set longer expiries on upload.
alter table public.documents alter column expires_at set default now() + interval '3 days';

-- One-time page packs bought with Razorpay Orders. Recorded only by the signature-verified order.paid webhook (unique
-- order id: a repeated delivery adds nothing). The pages count only in the UTC month bought (period_start).
create table public.page_topups (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  provider_order_id text not null unique,
  pages int not null check (pages > 0),
  amount numeric not null check (amount >= 0),   -- in the currency's main unit, as charged
  currency text not null,
  period_start date not null,
  created_at timestamptz not null default now()
);
create index page_topups_user_period_idx on public.page_topups (user_id, period_start);

-- API keys (Business and API plans). Only a SHA-256 of the key is stored; the key itself is shown once at creation.
create table public.api_keys (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  name text not null check (length(trim(name)) between 1 and 80),
  key_hash text not null unique check (key_hash ~ '^[0-9a-f]{64}$'),
  prefix text not null,               -- first characters, so the owner can tell keys apart
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);
create index api_keys_user_idx on public.api_keys (user_id);

alter table public.page_topups enable row level security;
alter table public.api_keys enable row level security;
create policy "read own" on public.page_topups for select to authenticated using (user_id = (select auth.uid()));
create policy "read own" on public.api_keys for select to authenticated using (user_id = (select auth.uid()));
revoke all on table public.page_topups, public.api_keys from public, anon, authenticated, service_role;
grant select on table public.page_topups, public.api_keys to authenticated;
grant select, insert on table public.page_topups to service_role;
grant select, insert, update on table public.api_keys to service_role;  -- update: last_used_at, revoked_at

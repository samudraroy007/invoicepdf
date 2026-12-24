-- Supplier accounts, outgoing webhooks, emailed invoices and direct sending to accounting apps. Additive.
-- Server-only tables: RLS on with no policy and no browser grants (they hold secrets, or are read through the server).

-- The account/ledger each supplier's bills go to. supplier_key: the name as duplicate checks compare it (dupKey).
create table public.supplier_accounts (
  user_id uuid not null references auth.users (id) on delete cascade,
  supplier_key text not null check (length(supplier_key) between 1 and 500),
  account text not null check (length(trim(account)) between 1 and 200),
  primary key (user_id, supplier_key)
);

-- URLs told about extracted and reviewed invoices. secret signs each delivery (HMAC), so it is stored readable.
create table public.webhooks (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  url text not null check (url like 'https://%' and length(url) <= 2000),
  secret text not null,
  created_at timestamptz not null default now(),
  last_status text,                  -- the last delivery's result, e.g. "200" or "no reply"
  last_at timestamptz
);
create index webhooks_user_idx on public.webhooks (user_id);

-- The private address each workspace forwards invoices to: <token>@INBOUND_EMAIL_DOMAIN.
create table public.inbound_addresses (
  user_id uuid primary key references auth.users (id) on delete cascade,
  token text not null unique check (token ~ '^[0-9a-f]{20}$'),
  last_at timestamptz,
  last_result text check (length(last_result) <= 500)
);

-- One connected Xero organisation and one QuickBooks company per workspace. tokens: AES-256-GCM, key only in the
-- server's environment (ACCOUNTING_TOKEN_KEY).
create table public.accounting_connections (
  user_id uuid not null references auth.users (id) on delete cascade,
  provider text not null check (provider in ('xero', 'quickbooks')),
  tenant_id text not null,
  tenant_name text not null,
  tokens text not null,
  updated_at timestamptz not null default now(),
  primary key (user_id, provider)
);

-- Which invoice went where, so none is entered twice. remote_id is null while a send is running or its reply was lost.
create table public.accounting_sends (
  user_id uuid not null,
  document_id uuid not null,
  provider text not null check (provider in ('xero', 'quickbooks')),
  tenant_id text not null,
  remote_id text,
  created_at timestamptz not null default now(),
  primary key (document_id, provider, tenant_id),
  foreign key (document_id, user_id) references public.documents (id, user_id) on delete cascade
);

alter table public.supplier_accounts enable row level security;
alter table public.webhooks enable row level security;
alter table public.inbound_addresses enable row level security;
alter table public.accounting_connections enable row level security;
alter table public.accounting_sends enable row level security;
revoke all on table public.supplier_accounts, public.webhooks, public.inbound_addresses, public.accounting_connections, public.accounting_sends
  from public, anon, authenticated, service_role;
grant select, insert, update, delete on table public.supplier_accounts, public.webhooks, public.inbound_addresses, public.accounting_connections, public.accounting_sends
  to service_role;

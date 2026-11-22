-- Initial schema for the document extraction SaaS.
-- PREPARED, NOT APPLIED. Apply to a staging project first (`supabase db push`), never straight to production.
--
-- Access model
--   * Every row carries user_id. RLS lets a signed-in user SELECT only their own rows.
--   * All writes (uploads, job state, extraction results, corrections, deletes, billing) go through
--     server code using the service role, after that code checks the session user owns the row.
--     The only direct client write is the profile display name.
--   * subscriptions change only from verified Razorpay webhooks (server-side). Never from the browser.
--   * Child tables reference (parent_id, user_id) together, so a row can never point at another user's parent.

-- ---------- helpers ----------

create function public.set_updated_at() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.updated_at = now();
  return new;
end $$;

-- ---------- profiles ----------

create table public.profiles (
  user_id uuid primary key references auth.users (id) on delete cascade,
  email text,
  full_name text check (length(full_name) <= 200),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (user_id, email) values (new.id, new.email) on conflict do nothing;
  return new;
end $$;

create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- ---------- documents (one uploaded PDF) ----------

create table public.documents (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  kind text not null check (kind in ('invoice', 'bank_statement')),
  file_name text not null check (length(file_name) between 1 and 255),
  storage_path text not null unique,  -- '<user_id>/<document_id>.pdf' in the private 'documents' bucket
  size_bytes bigint not null check (size_bytes > 0),
  pages int not null check (pages > 0),
  sha256 text check (sha256 ~ '^[0-9a-f]{64}$'),
  status text not null default 'queued'
    check (status in ('queued', 'processing', 'needs_review', 'ready', 'failed')),
  extractor text check (extractor in ('claude', 'heuristic')),
  error text,                          -- user-facing message only, never document contents
  issues jsonb not null default '[]',  -- validation findings, same shape as lib/schema.ts Issue[]
  expires_at timestamptz,              -- when the stored PDF is auto-deleted; null = keep
  file_deleted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, user_id),
  check (storage_path like user_id::text || '/%')
);
create index documents_user_created_idx on public.documents (user_id, created_at desc);
create index documents_expiry_idx on public.documents (expires_at)
  where expires_at is not null and file_deleted_at is null;

-- ---------- extraction_jobs (durable queue) ----------

create table public.extraction_jobs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  document_id uuid not null,
  kind text not null check (kind in ('invoice', 'bank_statement')),  -- invoice and bank workers claim separately
  status text not null default 'queued'
    check (status in ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
  attempts int not null default 0,
  max_attempts int not null default 3 check (max_attempts between 1 and 10),
  run_after timestamptz not null default now(),  -- retry backoff
  timeout_seconds int not null default 300 check (timeout_seconds between 30 and 900),
  locked_by text,
  locked_until timestamptz,                      -- lease: expired = worker died, job is reclaimed
  last_error text,                               -- error class/message only, never document contents
  model text,
  input_tokens bigint not null default 0,        -- summed across attempts: every attempt costs money
  output_tokens bigint not null default 0,
  cost_usd numeric(12, 6) not null default 0,
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (document_id, user_id) references public.documents (id, user_id) on delete cascade
);
-- Idempotency: at most one live job per document, so double clicks / retries cannot run it twice.
create unique index extraction_jobs_one_live_per_document on public.extraction_jobs (document_id)
  where status in ('queued', 'running');
create index extraction_jobs_queued_idx on public.extraction_jobs (kind, run_after) where status = 'queued';
create index extraction_jobs_lease_idx on public.extraction_jobs (locked_until) where status = 'running';
create index extraction_jobs_user_idx on public.extraction_jobs (user_id, created_at desc);

-- ---------- invoices ----------

create table public.invoices (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  document_id uuid not null unique,
  supplier_name text,
  supplier_address text,
  supplier_tax_id text,
  customer_name text,
  customer_address text,
  customer_tax_id text,
  invoice_number text,
  -- Text, as extracted: an invalid date is kept and flagged for review, not dropped.
  invoice_date text,
  due_date text,
  currency text,
  po_number text,
  payment_terms text,
  -- numeric without scale keeps the printed precision; null = not on the document, 0 = document says zero.
  subtotal numeric,
  discount numeric,
  tax_amount numeric,
  total numeric,
  amount_paid numeric,
  amount_due numeric,
  bank_details text,
  notes text,
  uncertain_fields text[] not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, user_id),
  foreign key (document_id, user_id) references public.documents (id, user_id) on delete cascade
);
create index invoices_user_date_idx on public.invoices (user_id, invoice_date);
create index invoices_duplicate_idx on public.invoices
  (user_id, lower(trim(supplier_name)), lower(trim(invoice_number)));

create table public.invoice_line_items (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  invoice_id uuid not null,
  position int not null check (position >= 0),
  description text,
  sku text,
  quantity numeric,
  unit text,
  unit_price numeric,
  discount numeric,
  tax_rate numeric,  -- percent, e.g. 18 for 18%
  tax_amount numeric,
  line_total numeric,
  source_page int check (source_page > 0),
  created_at timestamptz not null default now(),
  unique (invoice_id, position),
  foreign key (invoice_id, user_id) references public.invoices (id, user_id) on delete cascade
);
create index invoice_line_items_user_idx on public.invoice_line_items (user_id);

-- ---------- bank statements (schema only; extraction comes in a later stage) ----------

create table public.bank_statements (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  document_id uuid not null unique,
  bank_name text,
  account_holder text,
  account_number_masked text check (length(account_number_masked) <= 34),  -- e.g. 'XXXXXX1234'; never the full number
  ifsc text,
  currency text,
  period_start date,
  period_end date,
  opening_balance numeric,
  closing_balance numeric,
  total_credits numeric,
  total_debits numeric,
  uncertain_fields text[] not null default '{}',
  issues jsonb not null default '[]',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, user_id),
  foreign key (document_id, user_id) references public.documents (id, user_id) on delete cascade
);
create index bank_statements_user_idx on public.bank_statements (user_id, period_end desc);

create table public.bank_transactions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  statement_id uuid not null,
  position int not null check (position >= 0),
  txn_date date,
  value_date date,
  description text,
  reference text,  -- cheque / UTR / ref number
  debit numeric check (debit >= 0),
  credit numeric check (credit >= 0),
  balance numeric,
  source_page int check (source_page > 0),
  created_at timestamptz not null default now(),
  unique (statement_id, position),
  foreign key (statement_id, user_id) references public.bank_statements (id, user_id) on delete cascade
);
create index bank_transactions_user_date_idx on public.bank_transactions (user_id, txn_date);

-- ---------- billing (Razorpay) ----------

create table public.subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  plan text not null,                      -- app plan key
  status text not null check (status in   -- Razorpay subscription states
    ('created', 'authenticated', 'active', 'pending', 'halted', 'cancelled', 'completed', 'expired', 'paused')),
  provider text not null default 'razorpay' check (provider = 'razorpay'),
  provider_subscription_id text not null unique,
  provider_customer_id text,
  provider_plan_id text not null,
  monthly_page_limit int not null check (monthly_page_limit >= 0),  -- entitlement snapshot at purchase
  current_period_start timestamptz,
  current_period_end timestamptz,
  cancel_at_period_end boolean not null default false,
  last_event_at timestamptz,               -- newest webhook applied; older, out-of-order events are ignored
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index subscriptions_user_idx on public.subscriptions (user_id);
create unique index subscriptions_one_live_per_user on public.subscriptions (user_id)
  where status in ('authenticated', 'active', 'pending');

-- Webhook inbox: every verified Razorpay event once (dedupe on the x-razorpay-event-id header). Service role only.
create table public.billing_events (
  id uuid primary key default gen_random_uuid(),
  provider text not null default 'razorpay',
  provider_event_id text not null,
  event_type text not null,
  user_id uuid references auth.users (id) on delete set null,
  payload jsonb not null,  -- signature-verified body
  received_at timestamptz not null default now(),
  processed_at timestamptz,
  error text,
  unique (provider, provider_event_id)
);

-- Billable usage: one row per successful job (unique job_id), so retries never double-count.
-- Survives document deletion. API cost per attempt lives on extraction_jobs.
create table public.usage_records (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  document_id uuid references public.documents (id) on delete set null,
  job_id uuid unique references public.extraction_jobs (id) on delete set null,
  kind text not null check (kind in ('invoice', 'bank_statement')),
  pages int not null check (pages >= 0),
  period_start date not null,  -- billing period this counts against
  created_at timestamptz not null default now()
);
create index usage_records_user_period_idx on public.usage_records (user_id, period_start);

-- ---------- audit log ----------

create table public.audit_logs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users (id) on delete set null,
  actor text not null check (actor in ('user', 'system', 'webhook', 'admin')),
  action text not null,               -- e.g. 'document.uploaded', 'export.created', 'subscription.activated'
  entity_type text,
  entity_id uuid,
  metadata jsonb not null default '{}',  -- ids, counts, statuses only. Never document contents.
  ip inet,
  created_at timestamptz not null default now()
);
create index audit_logs_user_idx on public.audit_logs (user_id, created_at desc);

-- ---------- updated_at triggers ----------

create trigger profiles_updated_at before update on public.profiles for each row execute function public.set_updated_at();
create trigger documents_updated_at before update on public.documents for each row execute function public.set_updated_at();
create trigger extraction_jobs_updated_at before update on public.extraction_jobs for each row execute function public.set_updated_at();
create trigger invoices_updated_at before update on public.invoices for each row execute function public.set_updated_at();
create trigger bank_statements_updated_at before update on public.bank_statements for each row execute function public.set_updated_at();
create trigger subscriptions_updated_at before update on public.subscriptions for each row execute function public.set_updated_at();

-- ---------- row level security ----------

alter table public.profiles enable row level security;
alter table public.documents enable row level security;
alter table public.extraction_jobs enable row level security;
alter table public.invoices enable row level security;
alter table public.invoice_line_items enable row level security;
alter table public.bank_statements enable row level security;
alter table public.bank_transactions enable row level security;
alter table public.subscriptions enable row level security;
alter table public.billing_events enable row level security;  -- no policies: service role only
alter table public.usage_records enable row level security;
alter table public.audit_logs enable row level security;

-- Belt and braces on top of RLS: browser roles get read access only.
revoke all on all tables in schema public from anon;
revoke insert, update, delete, truncate on all tables in schema public from authenticated;
grant update (full_name) on public.profiles to authenticated;

-- (select auth.uid()) is evaluated once per query instead of once per row.
create policy "read own" on public.profiles for select to authenticated using (user_id = (select auth.uid()));
create policy "update own name" on public.profiles for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "read own" on public.documents for select to authenticated using (user_id = (select auth.uid()));
create policy "read own" on public.extraction_jobs for select to authenticated using (user_id = (select auth.uid()));
create policy "read own" on public.invoices for select to authenticated using (user_id = (select auth.uid()));
create policy "read own" on public.invoice_line_items for select to authenticated using (user_id = (select auth.uid()));
create policy "read own" on public.bank_statements for select to authenticated using (user_id = (select auth.uid()));
create policy "read own" on public.bank_transactions for select to authenticated using (user_id = (select auth.uid()));
create policy "read own" on public.subscriptions for select to authenticated using (user_id = (select auth.uid()));
create policy "read own" on public.usage_records for select to authenticated using (user_id = (select auth.uid()));
create policy "read own" on public.audit_logs for select to authenticated using (user_id = (select auth.uid()));

-- ---------- private storage ----------

-- 20 MB matches MAX_UPLOAD_MB's default. The server validates PDF contents itself; this is a second gate.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('documents', 'documents', false, 20971520, array['application/pdf'])
on conflict (id) do nothing;

-- Users can read only objects in their own folder. Uploads, deletes and signed download URLs are server-side.
create policy "documents: read own folder" on storage.objects for select to authenticated
  using (bucket_id = 'documents' and (storage.foldername(name))[1] = (select auth.uid())::text);

-- ---------- queue: claim one job ----------

-- Called by the worker with the service role. Fails jobs whose lease expired with no attempts left,
-- then leases the next due job of p_kind. SKIP LOCKED lets several workers run safely in parallel.
create function public.claim_extraction_job(p_worker text, p_kind text)
returns setof public.extraction_jobs
language plpgsql set search_path = '' as $$
begin
  with dead as (
    update public.extraction_jobs
       set status = 'failed', last_error = 'Timed out', finished_at = now(), locked_by = null, locked_until = null
     where status = 'running' and locked_until < now() and attempts >= max_attempts
     returning document_id
  )
  update public.documents d
     set status = 'failed', error = 'Processing timed out. Click Reprocess to try again.'
    from dead where d.id = dead.document_id;

  return query
  update public.extraction_jobs j
     set status = 'running',
         attempts = j.attempts + 1,
         locked_by = p_worker,
         locked_until = now() + make_interval(secs => j.timeout_seconds),
         started_at = coalesce(j.started_at, now())
   where j.id = (
     select c.id from public.extraction_jobs c
      where c.kind = p_kind
        and c.attempts < c.max_attempts
        and ((c.status = 'queued' and c.run_after <= now())
          or (c.status = 'running' and c.locked_until < now()))
      order by c.run_after
      limit 1
      for update skip locked)
  returning j.*;
end $$;

revoke execute on function public.claim_extraction_job(text, text) from public, anon, authenticated;
grant execute on function public.claim_extraction_job(text, text) to service_role;

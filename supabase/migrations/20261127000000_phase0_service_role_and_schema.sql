-- Phase 0 (persistent, user-owned documents): minimum service_role privileges and the schema gaps found in the
-- existing product. PREPARED, NOT APPLIED. Additive only: nothing is revoked, no RLS policy changes, no data rewritten.
--
-- service_role bypasses RLS but not GRANT checks, and nothing in the earlier migrations granted it any table access
-- (verified on the development project). These grants are the least the planned server-side backend needs.
-- Excluded on purpose until their phase: profiles, subscriptions, billing_events, bank_statements, bank_transactions.
-- Not touched: anon, authenticated, the storage schema (buckets, objects, policies), default privileges.

-- ---------- service_role privileges ----------

grant usage on schema public to service_role;

grant select, insert, update, delete on table public.documents to service_role;
grant select, insert, update on table public.extraction_jobs to service_role;  -- claim_extraction_job also updates documents
grant select, insert, update, delete on table public.invoices to service_role;
grant select, insert, delete on table public.invoice_line_items to service_role;  -- replaced wholesale, never edited in place
grant select, insert on table public.usage_records to service_role;  -- select: ON CONFLICT (job_id) needs it
grant insert on table public.audit_logs to service_role;  -- append-only

-- ---------- documents: statuses and extractors the app already uses ----------

alter table public.documents drop constraint if exists documents_status_check;
alter table public.documents add constraint documents_status_check
  check (status in ('queued', 'processing', 'needs_review', 'ready', 'failed', 'on_hold'));

alter table public.documents drop constraint if exists documents_extractor_check;
alter table public.documents add constraint documents_extractor_check
  check (extractor in ('claude', 'gemini', 'heuristic'));

-- ---------- new columns ----------

-- Pre-extraction quality assessment (same shape as lib/quality-messages.ts Quality).
alter table public.documents add column quality jsonb;

-- Review bookkeeping. corrections is the field-level change log; the app caps it at 500 entries.
alter table public.invoices add column reviewed_at timestamptz;
alter table public.invoices add column corrections jsonb not null default '[]';
alter table public.invoices add constraint invoices_corrections_array_max_500 check (
  case when jsonb_typeof(corrections) = 'array' then jsonb_array_length(corrections) <= 500 else false end
);

-- ---------- optimistic concurrency ----------

-- Every update of a document row bumps version. Writers read it, then update ... where version = <read value>.
alter table public.documents add column version bigint not null default 1;

create function public.bump_document_version() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.version = old.version + 1;
  return new;
end $$;

create trigger documents_bump_version before update on public.documents
  for each row execute function public.bump_document_version();

revoke execute on function public.bump_document_version() from public, anon, authenticated;

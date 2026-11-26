-- Explicit table privileges for the browser roles. PREPARED, NOT APPLIED.
--
-- Why: RLS policies only filter rows a role is already allowed to touch. Supabase no longer grants new public
-- tables to anon/authenticated by default, so without these GRANTs every "read own" policy below is unreachable
-- and signed-in users get "permission denied" (this broke profile loading on the development project).
--
-- Only SELECT is granted, and only on tables that already have a "read own" policy for authenticated.
-- Nothing is revoked and no policy changes. Writes stay server-side; the one browser write (profiles.full_name)
-- is the column-level UPDATE grant from the initial migration, which this does not widen.
-- anon gets nothing: no signed-out query touches these tables. billing_events has no policy and stays service-only.
-- Storage (storage.objects) privileges are managed by Supabase itself and are not touched here.

grant select on table
  public.profiles,
  public.documents,
  public.extraction_jobs,
  public.invoices,
  public.invoice_line_items,
  public.bank_statements,
  public.bank_transactions,
  public.subscriptions,
  public.usage_records,
  public.audit_logs
to authenticated;

-- Re-assert the intended column-level write so a fresh project doesn't depend on the earlier statement alone.
grant update (full_name) on public.profiles to authenticated;

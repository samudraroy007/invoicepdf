-- Phase 2, step 4: export history table and the transactional document-state save for the future Postgres repository.
-- PREPARED, NOT APPLIED. Additive only: no existing table, grant, policy or row is changed.

-- ---------- exports (download history; lib/schema.ts ExportRecord) ----------

-- Plain CREATE (not IF NOT EXISTS) on purpose: if some other "exports" table already existed, this fails loudly
-- instead of silently attaching the grants and policy below to a table of unknown shape.
create table public.exports (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,  -- history goes with the account, like documents
  format text not null check (format in ('xlsx', 'csv')),
  -- No foreign key, by design: history must outlive the documents it lists (deleting a document leaves its past
  -- exports in place, as the JSON store does). The server fills this only from the owner's own documents.
  document_ids uuid[] not null check (cardinality(document_ids) > 0 and array_position(document_ids, null) is null),
  created_at timestamptz not null default now()
);
-- Newest-first listing per user; also serves the per-user trim to the newest 200.
create index exports_user_created_idx on public.exports (user_id, created_at desc);

alter table public.exports enable row level security;
create policy "read own" on public.exports for select to authenticated using (user_id = (select auth.uid()));

-- Explicit privileges whatever the project's default privileges are. Browsers only read their own rows (RLS above);
-- exports are written server-side. service_role: insert a record, list, and delete when trimming history.
-- No UPDATE for anyone: an export record is never edited.
revoke all on table public.exports from public, anon, authenticated, service_role;
grant select on table public.exports to authenticated;
grant select, insert, delete on table public.exports to service_role;

-- ---------- JSON shape check used by save_document_state ----------

-- True when v is an object with exactly the keys of shape, each value of the jsonb type shape names, or JSON null
-- (except "array" keys, which back NOT NULL columns). The CASE keeps jsonb_each from erroring on non-objects.
create function public.jsonb_has_shape(v jsonb, shape jsonb) returns boolean
language sql immutable set search_path = '' as $$
  select jsonb_typeof(v) = 'object' and not exists (
    select 1
      from jsonb_each(case when jsonb_typeof(v) = 'object' then v else '{}'::jsonb end) e
      full join jsonb_each_text(shape) s on s.key = e.key
     where e.key is null or s.key is null
        or not (jsonb_typeof(e.value) = s.value or (jsonb_typeof(e.value) = 'null' and s.value <> 'array')))
$$;

-- ---------- save_document_state: one document's extraction/review state, all or nothing ----------

-- Contract (the repository passes lib/repo/mappers.ts docToRows output):
--   p_user_id, p_document_id   owner and document; a document of another user is indistinguishable from a missing one
--   p_expected_version         documents.version the caller read
--   p_status .. p_quality      document columns that change after upload (status/extractor checked by table constraints)
--   p_invoice                  InvoiceRow object, or null = the document has no invoice (row, line items, review removed)
--   p_line_items               LineItemRow array with positions 0..n-1 in order; null or [] when p_invoice is null
-- Returns (outcome, current_version):
--   ('saved', new version) | ('not_found', null) | ('version_conflict', stored version)
-- Invalid input raises SQLSTATE 22004/22023 with a fixed message (never values); table constraints raise 23xxx.
-- Any error rolls back every change the call made.
--
-- SECURITY INVOKER: it runs with the caller's (service_role's) existing table grants and adds no privileges.
-- Not updated here: file_name, size_bytes, pages, storage_path, kind, created_at (set once on insert, checked by
-- table constraints) and updated_at (the documents_updated_at trigger sets it to now() on every update).
create function public.save_document_state(
  p_user_id uuid,
  p_document_id uuid,
  p_expected_version bigint,
  p_status text,
  p_extractor text,
  p_error text,
  p_issues jsonb,
  p_quality jsonb,
  p_invoice jsonb,
  p_line_items jsonb,
  out outcome text,
  out current_version bigint
)
language plpgsql security invoker set search_path = '' as $$
declare
  invoice_shape constant jsonb := '{
    "user_id": "string", "document_id": "string",
    "supplier_name": "string", "supplier_address": "string", "supplier_tax_id": "string",
    "customer_name": "string", "customer_address": "string", "customer_tax_id": "string",
    "invoice_number": "string", "invoice_date": "string", "due_date": "string", "currency": "string",
    "po_number": "string", "payment_terms": "string",
    "subtotal": "number", "discount": "number", "tax_amount": "number", "total": "number",
    "amount_paid": "number", "amount_due": "number",
    "bank_details": "string", "notes": "string",
    "uncertain_fields": "array", "reviewed_at": "string", "corrections": "array"}';
  line_shape constant jsonb := '{
    "user_id": "string", "position": "number", "description": "string", "sku": "string",
    "quantity": "number", "unit": "string", "unit_price": "number", "discount": "number",
    "tax_rate": "number", "tax_amount": "number", "line_total": "number", "source_page": "number"}';
  stored_version bigint;
  v_invoice_id uuid;
begin
  if p_user_id is null or p_document_id is null or p_expected_version is null then
    raise exception 'save_document_state: user, document and expected version are required' using errcode = '22004';
  end if;
  -- JSON null and SQL null mean the same thing here.
  p_quality := nullif(p_quality, 'null'::jsonb);
  p_invoice := nullif(p_invoice, 'null'::jsonb);
  p_line_items := nullif(p_line_items, 'null'::jsonb);

  if jsonb_typeof(p_issues) is distinct from 'array'
     or jsonb_typeof(p_quality) <> 'object'
     or (p_invoice is null and p_line_items is distinct from '[]'::jsonb and p_line_items is not null)
  then
    raise exception 'save_document_state: invalid document state' using errcode = '22023';
  end if;
  if p_invoice is not null and (
       not public.jsonb_has_shape(p_invoice, invoice_shape)
       or p_invoice ->> 'user_id' is distinct from p_user_id::text
       or p_invoice ->> 'document_id' is distinct from p_document_id::text
       or jsonb_typeof(p_line_items) is distinct from 'array'
       or exists (
         select 1 from jsonb_array_elements(p_line_items) with ordinality li (v, n)
          where not public.jsonb_has_shape(li.v, line_shape)
             or li.v ->> 'user_id' is distinct from p_user_id::text
             or li.v -> 'position' is distinct from to_jsonb(li.n - 1)))
  then
    raise exception 'save_document_state: invalid invoice' using errcode = '22023';
  end if;

  -- Lock the owner's row, then compare versions: a concurrent save waits here and then sees the bumped version.
  select d.version into stored_version
    from public.documents d
   where d.id = p_document_id and d.user_id = p_user_id and d.kind = 'invoice'
     for update;
  if not found then
    outcome := 'not_found';
    return;
  end if;
  if stored_version <> p_expected_version then
    outcome := 'version_conflict';
    current_version := stored_version;
    return;
  end if;

  -- The only write to documents in this call, so documents_bump_version adds exactly 1. version is never set here.
  update public.documents d
     set status = p_status, extractor = p_extractor, error = p_error, issues = p_issues, quality = p_quality
   where d.id = p_document_id and d.user_id = p_user_id
  returning d.version into current_version;

  if p_invoice is null then
    -- Line items go by ON DELETE CASCADE; review data (reviewed_at, corrections) lives on this row and goes with it.
    delete from public.invoices i where i.document_id = p_document_id and i.user_id = p_user_id;
  else
    -- user_id / document_id come from the verified parameters; the composite foreign key ties them to the document.
    insert into public.invoices as i (
      user_id, document_id, supplier_name, supplier_address, supplier_tax_id, customer_name, customer_address,
      customer_tax_id, invoice_number, invoice_date, due_date, currency, po_number, payment_terms, subtotal, discount,
      tax_amount, total, amount_paid, amount_due, bank_details, notes, uncertain_fields, reviewed_at, corrections)
    select p_user_id, p_document_id, r.supplier_name, r.supplier_address, r.supplier_tax_id, r.customer_name,
           r.customer_address, r.customer_tax_id, r.invoice_number, r.invoice_date, r.due_date, r.currency, r.po_number,
           r.payment_terms, r.subtotal, r.discount, r.tax_amount, r.total, r.amount_paid, r.amount_due, r.bank_details,
           r.notes, r.uncertain_fields, r.reviewed_at, r.corrections
      from jsonb_populate_record(null::public.invoices, p_invoice) r
    on conflict (document_id) do update set
      supplier_name = excluded.supplier_name, supplier_address = excluded.supplier_address,
      supplier_tax_id = excluded.supplier_tax_id, customer_name = excluded.customer_name,
      customer_address = excluded.customer_address, customer_tax_id = excluded.customer_tax_id,
      invoice_number = excluded.invoice_number, invoice_date = excluded.invoice_date, due_date = excluded.due_date,
      currency = excluded.currency, po_number = excluded.po_number, payment_terms = excluded.payment_terms,
      subtotal = excluded.subtotal, discount = excluded.discount, tax_amount = excluded.tax_amount,
      total = excluded.total, amount_paid = excluded.amount_paid, amount_due = excluded.amount_due,
      bank_details = excluded.bank_details, notes = excluded.notes, uncertain_fields = excluded.uncertain_fields,
      reviewed_at = excluded.reviewed_at, corrections = excluded.corrections
    returning i.id into v_invoice_id;

    -- Line items are replaced wholesale (service_role has no UPDATE on them, by design).
    delete from public.invoice_line_items li where li.invoice_id = v_invoice_id;
    insert into public.invoice_line_items (
      user_id, invoice_id, position, description, sku, quantity, unit, unit_price, discount, tax_rate, tax_amount,
      line_total, source_page)
    select p_user_id, v_invoice_id, r.position, r.description, r.sku, r.quantity, r.unit,
           r.unit_price, r.discount, r.tax_rate, r.tax_amount, r.line_total, r.source_page
      from jsonb_array_elements(p_line_items) e (v),
           jsonb_populate_record(null::public.invoice_line_items, e.v) r;
  end if;

  outcome := 'saved';
end $$;

-- Server-only. Supabase's default privileges grant new functions to anon, authenticated and service_role,
-- so each is revoked by name, not just PUBLIC.
revoke execute on function public.jsonb_has_shape(jsonb, jsonb) from public, anon, authenticated;
revoke execute on function public.save_document_state(uuid, uuid, bigint, text, text, text, jsonb, jsonb, jsonb, jsonb)
  from public, anon, authenticated;
grant execute on function public.jsonb_has_shape(jsonb, jsonb) to service_role;  -- called by the invoker function
grant execute on function public.save_document_state(uuid, uuid, bigint, text, text, text, jsonb, jsonb, jsonb, jsonb)
  to service_role;

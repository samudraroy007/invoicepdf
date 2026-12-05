-- Plan features: client folders, saved export templates, team members (Business), accounting-software export formats
-- and HSN/SAC codes on line items (GST checks). Additive: no row is changed or removed.
-- Same access model as every table here: RLS on, browsers read only their own rows, all writes by the server
-- (service_role) after it has checked the session. Team members never get their own copy of anything: the server
-- resolves a member to the team owner's user_id (lib/owner.ts), so every existing owner filter keeps isolating data.

-- ---------- client folders (Pro and Business) ----------

create table public.clients (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  name text not null check (length(trim(name)) between 1 and 120),
  created_at timestamptz not null default now(),
  unique (id, user_id)
);
create unique index clients_user_name_idx on public.clients (user_id, lower(trim(name)));

alter table public.documents add column client_id uuid;
-- Composite key: a document can only ever point at a client of the same owner. Deleting a client clears only client_id.
alter table public.documents add constraint documents_client_fk
  foreign key (client_id, user_id) references public.clients (id, user_id) on delete set null (client_id);
create index documents_client_idx on public.documents (user_id, client_id) where client_id is not null;

-- ---------- saved export templates (Pro and Business) ----------

create table public.export_templates (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  name text not null check (length(trim(name)) between 1 and 80),
  columns jsonb not null check (jsonb_typeof(columns) = 'array' and jsonb_array_length(columns) between 1 and 60),  -- [{ "field": "...", "header": "..." }]
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index export_templates_user_name_idx on public.export_templates (user_id, lower(trim(name)));
create trigger export_templates_updated_at before update on public.export_templates for each row execute function public.set_updated_at();

-- ---------- team members (Business: owner + 4) ----------

-- A member signs in with their own account; the server treats them as the owner for documents and exports while the
-- owner's plan allows more than one user. One team per email. Billing and account deletion stay per person.
create table public.team_members (
  owner_id uuid not null references auth.users (id) on delete cascade,
  email text not null unique check (email = lower(trim(email)) and length(email) between 3 and 254),
  created_at timestamptz not null default now(),
  primary key (owner_id, email)
);

-- ---------- accounting-software export formats ----------

alter table public.exports drop constraint exports_format_check;
alter table public.exports add constraint exports_format_check
  check (format in ('xlsx', 'csv', 'tally', 'zoho', 'quickbooks', 'xero', 'template'));

-- ---------- HSN / SAC codes (India GST) ----------

alter table public.invoice_line_items add column hsn_code text check (length(hsn_code) <= 20);

-- save_document_state, unchanged except that line items now carry hsn_code (shape check and insert).
create or replace function public.save_document_state(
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
    "tax_rate": "number", "tax_amount": "number", "line_total": "number", "source_page": "number",
    "hsn_code": "string"}';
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
      line_total, source_page, hsn_code)
    select p_user_id, v_invoice_id, r.position, r.description, r.sku, r.quantity, r.unit,
           r.unit_price, r.discount, r.tax_rate, r.tax_amount, r.line_total, r.source_page, r.hsn_code
      from jsonb_array_elements(p_line_items) e (v),
           jsonb_populate_record(null::public.invoice_line_items, e.v) r;
  end if;

  outcome := 'saved';
end $$;

-- ---------- access ----------

alter table public.clients enable row level security;
alter table public.export_templates enable row level security;
alter table public.team_members enable row level security;
create policy "read own" on public.clients for select to authenticated using (user_id = (select auth.uid()));
create policy "read own" on public.export_templates for select to authenticated using (user_id = (select auth.uid()));
create policy "read own" on public.team_members for select to authenticated using (owner_id = (select auth.uid()));
revoke all on table public.clients, public.export_templates, public.team_members from public, anon, authenticated, service_role;
grant select on table public.clients, public.export_templates, public.team_members to authenticated;
grant select, insert, delete on table public.clients to service_role;
grant select, insert, update, delete on table public.export_templates to service_role;
grant select, insert, delete on table public.team_members to service_role;

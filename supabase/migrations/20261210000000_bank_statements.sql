-- Bank statements (paid add-on). A statement is a document of kind 'bank_statement' whose extracted data lives in
-- documents.statement (jsonb) and whose PDF, retention, job queue, lease fencing and page usage are exactly those of an
-- invoice. The bank_statements / bank_transactions tables from the initial schema stay unused for now.
-- Changes, all additive in effect for invoices:
--   * documents.statement: the statement JSON (lib/statement.ts Statement), null for invoices.
--   * enqueue_extraction_job: queues a document of either kind; the job takes the document's kind.
--   * complete_extraction_job: completes either kind; the usage record takes the document's kind.
--   * save_document_state: accepts a statement document only with no invoice (p_invoice null), so an invoice can
--     never be attached to a statement. Invoices behave exactly as before.
-- Workers claim 'invoice' jobs first, then 'bank_statement' ones (lib/queue.ts); the fairness rules apply per kind.

alter table public.documents add column statement jsonb check (statement is null or jsonb_typeof(statement) = 'object');
alter table public.documents add constraint documents_statement_kind check (statement is null or kind = 'bank_statement');

create or replace function public.enqueue_extraction_job(p_user_id uuid, p_document_id uuid, p_max_queued int default null, p_max_pages_month int default null)
returns uuid
language plpgsql security invoker set search_path = '' as $$
declare
  v_id uuid;
  v_pages int;
  v_used bigint;
  v_kind text;
begin
  if p_user_id is null or p_document_id is null then
    raise exception 'enqueue_extraction_job: user and document are required' using errcode = '22004';
  end if;
  if p_max_queued < 1 or p_max_pages_month < 1 then
    raise exception 'enqueue_extraction_job: limits must be positive' using errcode = '22023';
  end if;
  if p_max_queued is not null or p_max_pages_month is not null then
    perform pg_advisory_xact_lock(hashtextextended('public.enqueue_extraction_job:' || p_user_id::text, 0));
  end if;
  select d.pages, d.kind into v_pages, v_kind from public.documents d
   where d.id = p_document_id and d.user_id = p_user_id and d.status = 'queued'
     for update;
  if not found then
    return null;
  end if;
  select j.id into v_id from public.extraction_jobs j
   where j.document_id = p_document_id and j.user_id = p_user_id and j.status in ('queued', 'running');
  if found then
    return v_id;
  end if;
  if p_max_queued is not null and (select count(*) from public.extraction_jobs j
                                    where j.user_id = p_user_id and j.status in ('queued', 'running')) >= p_max_queued then
    raise exception 'enqueue_extraction_job: queue limit reached' using errcode = 'QF001';
  end if;
  if p_max_pages_month is not null then
    select coalesce((select sum(u.pages) from public.usage_records u
                      where u.user_id = p_user_id and u.period_start = (date_trunc('month', now() at time zone 'utc'))::date), 0)
         + coalesce((select sum(d.pages) from public.extraction_jobs j join public.documents d on d.id = j.document_id
                      where j.user_id = p_user_id and j.status in ('queued', 'running')), 0)
      into v_used;
    if v_used + v_pages > p_max_pages_month then
      raise exception 'enqueue_extraction_job: monthly page limit reached' using errcode = 'QP001';
    end if;
  end if;
  insert into public.extraction_jobs (user_id, document_id, kind) values (p_user_id, p_document_id, v_kind)
  on conflict (document_id) where status in ('queued', 'running') do nothing
  returning id into v_id;
  return v_id;
end $$;

create or replace function public.complete_extraction_job(
  p_job_id uuid,
  p_worker text,
  p_attempt int,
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
  v_status text;
  v_version bigint;
begin
  -- A finished job must leave its document in a settled state, never queued/processing.
  if p_status is null or p_status not in ('needs_review', 'ready', 'failed') then
    raise exception 'complete_extraction_job: invalid status' using errcode = '22023';
  end if;
  if p_job_id is null or p_user_id is null or p_document_id is null or p_expected_version is null then
    raise exception 'complete_extraction_job: job, user, document and expected version are required' using errcode = '22004';
  end if;

  select d.status, d.version into v_status, v_version from public.documents d
   where d.id = p_document_id and d.user_id = p_user_id
     for update;
  if not found then
    outcome := 'lease_lost';
    return;
  end if;
  perform 1 from public.extraction_jobs j
   where j.id = p_job_id and j.user_id = p_user_id and j.document_id = p_document_id and j.status = 'running'
     and j.locked_by = p_worker and j.attempts = p_attempt and j.locked_until > now()
     for update;
  if not found then
    outcome := 'lease_lost';
    return;
  end if;
  if v_status <> 'processing' then
    update public.extraction_jobs j
       set status = 'cancelled', finished_at = now(), locked_by = null, locked_until = null,
           last_error = 'document changed during extraction'
     where j.id = p_job_id;
    outcome := 'document_changed';
    return;
  end if;
  if v_version <> p_expected_version then
    outcome := 'version_conflict';
    current_version := v_version;
    return;
  end if;

  select s.outcome, s.current_version into outcome, current_version
    from public.save_document_state(p_user_id, p_document_id, p_expected_version, p_status, p_extractor, p_error,
                                    p_issues, p_quality, p_invoice, p_line_items) s;
  if outcome = 'saved' then
    update public.extraction_jobs j
       set status = 'succeeded', finished_at = now(), locked_by = null, locked_until = null, last_error = null
     where j.id = p_job_id;
    -- One billable row per job that produced a result (nothing read = 'failed' is not billed); the unique job_id makes
    -- a repeated completion harmless. Same transaction: a result is never saved without its usage, or the reverse.
    if p_status <> 'failed' then
      insert into public.usage_records (user_id, document_id, job_id, kind, pages, period_start)
      select p_user_id, p_document_id, p_job_id, d.kind, d.pages, (date_trunc('month', now() at time zone 'utc'))::date
        from public.documents d where d.id = p_document_id
      on conflict (job_id) do nothing;
    end if;
  end if;
end $$;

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
   where d.id = p_document_id and d.user_id = p_user_id and (d.kind = 'invoice' or p_invoice is null)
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

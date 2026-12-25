-- The document list and the dashboard ask the database for one page and a few totals instead of loading a customer's
-- whole history. Additive; safe to run again. Same rules as the local JSON store (lib/repo/json.ts); tests/document-search.test.ts
-- compares the two.

-- One page of ids, newest first within the chosen order, plus how many matched and how many invoices are in each status.
-- p_statuses: JSON list, null = any. p_client: null = any, 'none' = not filed, else a client id. p_q: lower case, null = any.
-- p_sort: 'uploaded', 'date', 'total' or 'activity'. A page past the end gives the last one.
create or replace function public.search_documents(p_user_id uuid, p_statuses jsonb, p_duplicates boolean, p_client text, p_q text, p_sort text, p_page int, p_size int)
returns jsonb
language sql stable security invoker set search_path = '' as $$
  with mine as (
    select d.id, d.status, d.created_at, d.updated_at, i.invoice_date, i.total,
           (p_statuses is null or p_statuses ? d.status)
       and (p_client is null or coalesce(d.client_id::text, 'none') = p_client)
       and (p_q is null or strpos(lower(d.file_name), p_q) > 0 or strpos(lower(i.supplier_name), p_q) > 0
            or strpos(lower(i.invoice_number), p_q) > 0 or strpos(lower(i.customer_name), p_q) > 0)
       -- Issues stored before kinds existed are recognised by their text, as issueKind() in lib/review.ts does.
       and (not p_duplicates or exists (
             select 1 from jsonb_array_elements(d.issues) x
              where coalesce(nullif(x ->> 'kind', ''), case
                      when x ->> 'message' ~* 'not found|confidence|uncertain' then 'other'
                      when x ->> 'message' ~* 'duplicate' then 'duplicate' end) = 'duplicate')) as hit
      from public.documents d
      left join public.invoices i on i.document_id = d.id and i.user_id = d.user_id
     where d.user_id = p_user_id and d.kind = 'invoice'
  ), n as (
    select count(*) as total, least(greatest(p_page, 1), greatest(ceil(count(*)::numeric / p_size), 1))::int as page from mine where hit
  ), ranked as (
    select m.id, row_number() over (order by
             case when p_sort = 'date' then nullif(m.invoice_date, '') collate "C" end desc nulls last,
             case when p_sort = 'total' then m.total end desc nulls last,
             case when p_sort = 'activity' then case when m.status in ('failed', 'needs_review', 'ready') then m.updated_at else m.created_at end end desc nulls last,
             m.created_at desc, m.id desc) as pos
      from mine m where m.hit
  )
  select jsonb_build_object(
    'total', n.total, 'page', n.page,
    'ids', coalesce((select jsonb_agg(r.id order by r.pos) from ranked r where r.pos > (n.page - 1)::bigint * p_size and r.pos <= n.page::bigint * p_size), '[]'),
    'statuses', coalesce((select jsonb_object_agg(s.status, s.c) from (select status, count(*) as c from mine group by status) s), '{}'))
  from n
$$;

-- The dashboard's totals: pages uploaded since p_month_start, what an export of everything would include, and invoiced
-- amounts per month ('YYYY-MM', p_from to p_to) in the customer's most common currency.
create or replace function public.document_stats(p_user_id uuid, p_month_start timestamptz, p_from text, p_to text)
returns jsonb
language sql stable security invoker set search_path = '' as $$
  with inv as (
    select i.total, i.tax_amount, i.invoice_date, i.currency, i.reviewed_at, d.issues, d.created_at
      from public.invoices i join public.documents d on d.id = i.document_id and d.user_id = i.user_id
     where i.user_id = p_user_id and d.kind = 'invoice'
  ), dated as (
    select * from inv where invoice_date <> '' and total is not null
  ), top as (  -- a tie goes to the currency of the newest upload; no row when no invoice names one
    select currency from dated where currency <> '' group by currency order by count(*) desc, max(created_at) desc limit 1
  )
  select jsonb_build_object(
    'pages', (select coalesce(sum(d.pages), 0) from public.documents d where d.user_id = p_user_id and d.kind = 'invoice' and d.created_at >= p_month_start),
    'count', (select count(*) from inv),
    'unreviewed', (select count(*) from inv where reviewed_at is null),
    'critical', (select count(*) from inv where reviewed_at is null and issues @> '[{"severity": "error"}]'),
    'currency', (select currency from top),
    'months', coalesce((select jsonb_agg(m) from (
       select left(invoice_date, 7) as key, sum(total) as total, coalesce(sum(tax_amount), 0) as tax, count(*) as count
         from dated where left(invoice_date, 7) collate "C" between p_from and p_to and currency is not distinct from (select currency from top)
        group by 1) m), '[]'))
$$;

revoke execute on function public.search_documents(uuid, jsonb, boolean, text, text, text, int, int) from public, anon, authenticated;
revoke execute on function public.document_stats(uuid, timestamptz, text, text) from public, anon, authenticated;
grant execute on function public.search_documents(uuid, jsonb, boolean, text, text, text, int, int) to service_role;
grant execute on function public.document_stats(uuid, timestamptz, text, text) to service_role;

-- Every column of the document list can be sorted, both ways: search_documents from 20261228000000_document_search.sql
-- with p_sort 'supplier', 'number', 'date', 'uploaded', 'deletes', 'status', 'issues', 'file', 'total' or 'activity', highest or
-- newest first, or the other way round with '_asc' added. Same rules as SORT_VALUE in lib/repo/json.ts. Safe to run again; grants are kept.
create or replace function public.search_documents(p_user_id uuid, p_statuses jsonb, p_duplicates boolean, p_client text, p_q text, p_sort text, p_page int, p_size int)
returns jsonb
language sql stable security invoker set search_path = '' as $$
  with mine as (
    select d.id, d.status, d.created_at, d.updated_at, i.document_id is not null as has_invoice,
           d.expires_at, d.file_name, d.issues, i.supplier_name, i.invoice_number, i.invoice_date, i.total,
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
  ), keyed as (  -- one of the two is what the chosen column compares; both null = blank, which comes last either way
    select m.id, m.created_at, right(p_sort, 4) = '_asc' as up,
           nullif(case split_part(p_sort, '_', 1)
             when 'supplier' then lower(m.supplier_name)
             when 'number' then lower(m.invoice_number)
             when 'date' then m.invoice_date
             when 'file' then lower(m.file_name) end, '') collate "C" as txt,
           case split_part(p_sort, '_', 1)
             when 'uploaded' then extract(epoch from m.created_at)
             when 'deletes' then extract(epoch from m.expires_at)
             when 'activity' then extract(epoch from case when m.status in ('failed', 'needs_review', 'ready') then m.updated_at else m.created_at end)
             when 'status' then array_position(array['on_hold', 'needs_review', 'failed', 'queued', 'processing', 'ready'], m.status)
             when 'issues' then case when m.has_invoice then jsonb_array_length(m.issues) end
             when 'total' then m.total end as num
      from mine m where m.hit
  ), ranked as (
    select k.id, row_number() over (order by
             k.txt is null and k.num is null,
             case when k.up then k.txt end, case when not k.up then k.txt end desc,
             case when k.up then k.num end, case when not k.up then k.num end desc,
             k.created_at desc, k.id desc) as pos
      from keyed k
  )
  select jsonb_build_object(
    'total', n.total, 'page', n.page,
    'ids', coalesce((select jsonb_agg(r.id order by r.pos) from ranked r where r.pos > (n.page - 1)::bigint * p_size and r.pos <= n.page::bigint * p_size), '[]'),
    'statuses', coalesce((select jsonb_object_agg(s.status, s.c) from (select status, count(*) as c from mine group by status) s), '{}'))
  from n
$$;

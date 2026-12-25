import Link from "next/link";
import { CloudUpload, FileText, SearchX, Search } from "lucide-react";
import { countsKey } from "@/lib/autorefresh";
import { AutoRefresh } from "@/components/bits";
import { AutoSubmitSelect } from "@/components/AutoSubmitSelect";
import { DocumentsTable } from "@/components/DocumentsTable";
import { EmptyState, PageHeader } from "@/components/ui";
import type { Books } from "@/components/SendToBooks";
import { availableProviders, listConnections, PROVIDER_NAME } from "@/lib/accounting";
import { repo } from "@/lib/repo";
import { pageWorkspace } from "@/lib/owner";

const TABS = [
  { key: "", label: "All" },
  { key: "needs_review", label: "Needs review" },
  { key: "ready", label: "Ready" },
  { key: "processing", label: "In progress" },
  { key: "failed", label: "Failed" },
  { key: "duplicates", label: "Duplicates" },
];
// Files held for quality warnings wait on the user, so they're listed under "Needs review".
const GROUPS: Record<string, string[]> = { processing: ["queued", "processing"], needs_review: ["needs_review", "on_hold"] };
const PAGE_SIZE = 25;

export const metadata = { title: "Documents" };

export default async function DocumentsPage({ searchParams }: PageProps<"/app/documents">) {
  const sp = await searchParams;
  const q = typeof sp.q === "string" ? sp.q.trim().toLowerCase() : "";
  const status = typeof sp.status === "string" ? sp.status : "";
  const sort = sp.sort === "date" || sp.sort === "total" ? sp.sort : "uploaded";

  const ws = await pageWorkspace();
  const providers = ws.perks.integrations ? availableProviders() : [];
  const [clients, templates, connections] = await Promise.all([
    ws.perks.clientFolders ? repo.listClients(ws.ownerId) : [],
    ws.perks.templates ? repo.listTemplates(ws.ownerId) : [],
    providers.length ? listConnections(ws.ownerId).catch(() => []) : [], // the page works without them
  ]);
  const books: Books[] = ws.perks.integrations ? [
    ...connections.filter((c) => providers.includes(c.provider)).map((c) => ({ id: c.provider, label: `${PROVIDER_NAME[c.provider]} (${c.tenant_name})` })),
    { id: "tally", label: "Tally on this computer" },
  ] : [];
  // "none" = not filed; an unknown id (a deleted folder) shows everything.
  const client = typeof sp.client === "string" && (sp.client === "none" || clients.some((c) => c.id === sp.client)) ? sp.client : "";
  const duplicates = status === "duplicates";
  const { docs, total, page, statuses } = await repo.searchDocuments(ws.ownerId, {
    q, client, sort, duplicates, page: Number(sp.page) || 1, size: PAGE_SIZE,
    ...(status && !duplicates && { statuses: Object.hasOwn(GROUPS, status) ? GROUPS[status] : [status] }),
  });
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const uploaded = Object.values(statuses).reduce((a, b) => a + b, 0);

  // Changing tab or search resets to page 1 (page is only kept when explicitly passed).
  const href = (p: Record<string, string>) => {
    const s = new URLSearchParams({ ...(q && { q }), ...(status && { status }), ...(client && { client }), ...(sort !== "uploaded" && { sort }), ...p });
    [...s].forEach(([k, v]) => !v && s.delete(k));
    return `/app/documents${s.size ? `?${s}` : ""}`;
  };

  return (
    <div className="space-y-5">
      <AutoRefresh active={!!(statuses.queued || statuses.processing)} state={countsKey(statuses)} />
      <PageHeader
        title="Documents"
        description={uploaded ? `${uploaded} uploaded` : "Invoices you upload appear here."}
        actions={<Link href="/app/upload" className="btn-primary"><CloudUpload className="size-4" aria-hidden /> Upload invoices</Link>}
      />

      {uploaded === 0 ? (
        <div className="card">
          <EmptyState
            icon={FileText}
            title="No documents yet"
            action={<Link href="/app/upload" className="btn-primary"><CloudUpload className="size-4" aria-hidden /> Upload your first invoice</Link>}
          >
            Upload supplier invoice PDFs or photos to extract their details and line items. You can review and correct the data here before exporting it.
          </EmptyState>
        </div>
      ) : (
        <>

      <nav className="flex flex-wrap gap-x-1 border-b border-line" aria-label="Filter by status">
        {TABS.map((t) => (
          <Link
            key={t.key}
            href={href({ status: t.key })}
            aria-current={status === t.key ? "page" : undefined}
            className={`border-b-2 px-3 py-2 text-sm whitespace-nowrap ${status === t.key ? "border-ink font-medium text-ink" : "border-transparent text-muted hover:text-ink"}`}
          >
            {t.label}
          </Link>
        ))}
      </nav>

      <form className="flex flex-wrap gap-2">
        {status && <input type="hidden" name="status" value={status} />}
        {clients.length > 0 && (
          <AutoSubmitSelect name="client" defaultValue={client} aria-label="Client folder" className="input w-auto">
            <option value="">All clients</option>
            <option value="none">Not filed</option>
            {clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </AutoSubmitSelect>
        )}
        <div className="relative w-full sm:w-72">
          <Search className="absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted" aria-hidden />
          <input name="q" defaultValue={q} placeholder="Search supplier, invoice #, file" aria-label="Search" className="input pl-9" />
        </div>
        <AutoSubmitSelect name="sort" defaultValue={sort} aria-label="Sort by" className="input w-auto">
          <option value="uploaded">Newest upload</option>
          <option value="date">Invoice date</option>
          <option value="total">Total (high to low)</option>
        </AutoSubmitSelect>
        <button className="btn">Search</button>
      </form>

      <DocumentsTable
        docs={docs}
        days={ws.perks.retentionDays}
        clients={ws.perks.clientFolders ? clients : null}
        templates={templates}
        integrations={ws.perks.integrations}
        books={books}
        empty={
          <EmptyState icon={SearchX} title="No documents match" action={<Link href="/app/documents" className="btn">Clear search and filters</Link>}>
            {q ? <>Nothing matches &ldquo;{q}&rdquo;{status ? " in this tab" : ""}. </> : status === "duplicates" ? "No possible duplicates found. " : "No documents have this status. "}
            Try another search or tab.
          </EmptyState>
        }
      />
      {pages > 1 && (
        <nav className="flex items-center justify-between gap-3 text-sm" aria-label="Pagination">
          <span className="text-muted">{(page - 1) * PAGE_SIZE + 1}–{Math.min(page * PAGE_SIZE, total)} of {total}</span>
          <span className="flex gap-2">
            {page > 1 ? <Link href={href({ page: String(page - 1) })} className="btn" rel="prev">Previous</Link> : <span className="btn opacity-50" aria-disabled="true">Previous</span>}
            {page < pages ? <Link href={href({ page: String(page + 1) })} className="btn" rel="next">Next</Link> : <span className="btn opacity-50" aria-disabled="true">Next</span>}
          </span>
        </nav>
      )}
        </>
      )}
    </div>
  );
}

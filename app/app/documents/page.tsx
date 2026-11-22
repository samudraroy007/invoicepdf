import Link from "next/link";
import { Search } from "lucide-react";
import { AutoRefresh } from "@/components/bits";
import { DocumentsTable } from "@/components/DocumentsTable";
import { Dropzone } from "@/components/Dropzone";
import { listDocuments } from "@/lib/db";

const TABS = [
  { key: "", label: "All" },
  { key: "needs_review", label: "Needs review" },
  { key: "ready", label: "Ready" },
  { key: "processing", label: "In progress" },
  { key: "failed", label: "Failed" },
];

export const metadata = { title: "Documents" };

export default async function DocumentsPage({ searchParams }: PageProps<"/app/documents">) {
  const sp = await searchParams;
  const q = typeof sp.q === "string" ? sp.q.trim().toLowerCase() : "";
  const status = typeof sp.status === "string" ? sp.status : "";
  const sort = sp.sort === "date" || sp.sort === "total" ? sp.sort : "uploaded";

  const all = listDocuments();
  let docs = all.filter((d) => {
    if (status === "processing" ? !["queued", "processing"].includes(d.status) : status && d.status !== status) return false;
    if (!q) return true;
    const i = d.invoice;
    return [d.fileName, i?.supplierName, i?.invoiceNumber, i?.customerName].some((v) => v?.toLowerCase().includes(q));
  });
  if (sort === "date") docs = docs.toSorted((a, b) => (b.invoice?.invoiceDate ?? "").localeCompare(a.invoice?.invoiceDate ?? ""));
  if (sort === "total") docs = docs.toSorted((a, b) => (b.invoice?.total ?? -Infinity) - (a.invoice?.total ?? -Infinity));

  const href = (p: Record<string, string>) => {
    const s = new URLSearchParams({ ...(q && { q }), ...(status && { status }), ...(sort !== "uploaded" && { sort }), ...p });
    [...s].forEach(([k, v]) => !v && s.delete(k));
    return `/app/documents${s.size ? `?${s}` : ""}`;
  };

  return (
    <div className="space-y-5">
      <AutoRefresh active={all.some((d) => d.status === "queued" || d.status === "processing")} />
      <div className="flex flex-wrap items-end gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Documents</h1>
          <p className="mt-1 text-sm text-muted">{all.length} uploaded</p>
        </div>
        <div className="ml-auto w-full sm:w-96"><Dropzone compact /></div>
      </div>

      <nav className="flex gap-1 overflow-x-auto border-b border-line" aria-label="Filter by status">
        {TABS.map((t) => (
          <Link
            key={t.key}
            href={href({ status: t.key })}
            className={`border-b-2 px-3 py-2 text-sm whitespace-nowrap ${status === t.key ? "border-ink font-medium text-ink" : "border-transparent text-muted hover:text-ink"}`}
          >
            {t.label}
          </Link>
        ))}
      </nav>

      <form className="flex flex-wrap gap-2">
        {status && <input type="hidden" name="status" value={status} />}
        <div className="relative w-full sm:w-72">
          <Search className="absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted" aria-hidden />
          <input name="q" defaultValue={q} placeholder="Search supplier, invoice #, file" aria-label="Search" className="input pl-9" />
        </div>
        <select name="sort" defaultValue={sort} aria-label="Sort" className="input w-auto">
          <option value="uploaded">Newest upload</option>
          <option value="date">Invoice date</option>
          <option value="total">Total (high to low)</option>
        </select>
        <button className="btn">Apply</button>
      </form>

      <DocumentsTable docs={docs} />
    </div>
  );
}

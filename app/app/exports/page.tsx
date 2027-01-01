import { connection } from "next/server";
import Link from "next/link";
import { FileSpreadsheet, History } from "lucide-react";
import { EmptyState } from "@/components/ui";
import { ExportButton, ExportReminder } from "@/components/ExportButton";
import { exportCheck } from "@/lib/review";
import { repo } from "@/lib/repo";
import { pageOwner } from "@/lib/owner";

export const metadata = { title: "Exports" };

export default async function ExportsPage() {
  await connection();
  const owner = await pageOwner();
  const [exports, documents] = await Promise.all([repo.listExports(owner), repo.listDocuments(owner)]);
  const ready = documents.filter((d) => d.invoice);
  const unreviewed = ready.filter((d) => d.status === "needs_review").length;
  const check = exportCheck(ready);
  const held = documents.filter((d) => d.status === "on_hold").length;

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Exports</h1>
        <p className="mt-1 text-sm text-muted">Workbooks contain three sheets: Invoice Summary, Line Items and Extraction Issues.</p>
      </div>

      <div className="card flex flex-wrap items-center gap-4 p-5">
        <span className="grid size-11 place-items-center rounded-xl bg-green-soft text-green"><FileSpreadsheet className="size-5" /></span>
        <div>
          <div className="font-medium">Export everything</div>
          <div className="text-sm text-muted">
            {ready.length} extracted invoice{ready.length === 1 ? "" : "s"}
            {unreviewed > 0 && <span className="text-orange"> · {unreviewed} still need review</span>}
            {held > 0 && <span className="text-orange"> · {held} waiting for a quality decision (not included)</span>}
          </div>
        </div>
        <div className="ml-auto flex gap-2">
          {ready.length > 0 ? (
            <>
              <ExportButton format="xlsx" primary check={check} />
              <ExportButton format="csv" check={check} />
            </>
          ) : (
            <Link href="/app/upload" className="btn">Upload invoices</Link>
          )}
        </div>
      </div>

      {ready.length > 0 && <ExportReminder check={check} className="-mt-2 px-1" />}

      <section className="card">
        <h2 className="border-b border-line p-4 font-semibold">History</h2>
        {exports.length === 0 ? (
          <EmptyState icon={History} title="No exports yet" action={<Link href="/app/documents" className="btn">Go to documents</Link>}>
            Each time you download Excel or CSV from the Documents page or an invoice review, it&apos;s listed here so you can download it again later.
          </EmptyState>
        ) : (
          <ul className="divide-y divide-line">
            {exports.map((e) => {
              const ids = e.docIds.filter((id) => documents.some((d) => d.id === id && d.invoice));
              return (
                <li key={e.id} className="flex flex-wrap items-center gap-3 px-4 py-3 text-sm">
                  <span className="rounded-md bg-side px-2 py-0.5 text-xs font-medium uppercase">{e.format}</span>
                  <span>{e.docIds.length} invoice{e.docIds.length === 1 ? "" : "s"}</span>
                  <span className="text-muted">{new Date(e.at).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })}</span>
                  {ids.length > 0 ? (e.format === "template" ? null : (
                    <span className="ml-auto"><ExportButton format={e.format} ids={ids} label="Download again" title="Regenerates from current (possibly corrected) data" check={exportCheck(documents.filter((d) => ids.includes(d.id)))} /></span>
                  )) : (
                    <span className="ml-auto text-xs text-muted">Documents deleted</span>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}

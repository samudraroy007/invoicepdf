import { connection } from "next/server";
import { Download, FileSpreadsheet } from "lucide-react";
import { read } from "@/lib/db";

export default async function ExportsPage() {
  await connection();
  const { exports, documents } = read();
  const ready = documents.filter((d) => d.invoice);
  const unreviewed = ready.filter((d) => d.status === "needs_review").length;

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
          </div>
        </div>
        <div className="ml-auto flex gap-2">
          {ready.length > 0 ? (
            <>
              <a href="/api/export?format=xlsx" className="btn-primary"><Download className="size-4" /> Excel</a>
              <a href="/api/export?format=csv" className="btn"><Download className="size-4" /> CSV</a>
            </>
          ) : (
            <span className="text-sm text-muted">Upload invoices first.</span>
          )}
        </div>
      </div>

      <section className="card">
        <h2 className="border-b border-line p-4 font-semibold">History</h2>
        {exports.length === 0 ? (
          <p className="p-8 text-center text-sm text-muted">No exports yet.</p>
        ) : (
          <ul className="divide-y divide-line">
            {exports.map((e) => {
              const ids = e.docIds.filter((id) => documents.some((d) => d.id === id && d.invoice));
              return (
                <li key={e.id} className="flex flex-wrap items-center gap-3 px-4 py-3 text-sm">
                  <span className="rounded-md bg-side px-2 py-0.5 text-xs font-medium uppercase">{e.format}</span>
                  <span>{e.docIds.length} invoice{e.docIds.length === 1 ? "" : "s"}</span>
                  <span className="text-muted">{new Date(e.at).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })}</span>
                  {ids.length > 0 ? (
                    <a href={`/api/export?format=${e.format}&ids=${ids.join(",")}`} className="btn ml-auto" title="Regenerates from current (possibly corrected) data">
                      <Download className="size-4" /> Download again
                    </a>
                  ) : (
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

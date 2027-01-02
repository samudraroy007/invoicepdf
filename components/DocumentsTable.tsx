"use client";
import { useRouter } from "next/navigation";
import { useState, type ReactNode } from "react";
import { ArrowDown, ArrowUp, ChevronsUpDown, Clock, FolderInput, RotateCw, Trash2 } from "lucide-react";
import { fileSize, money, shortDate } from "@/lib/format";
import type { Client, Doc, ExportFormat, ExportTemplate } from "@/lib/schema";
import type { SortDir, SortKey } from "@/lib/doc-sort";
import { HoverLink, LinkBusy, StatusBadge } from "./bits";
import { ConfirmDialog } from "./ConfirmDialog";
import { keptUntil, RETENTION_DAYS } from "@/lib/retention";
import { DeletesIn, extendDocuments } from "./Retention";
import { exportCheck, issueKind } from "@/lib/review";

function DupTag({ doc, className = "" }: { doc: Doc; className?: string }) {
  const i = doc.issues.find((x) => issueKind(x) === "duplicate");
  if (!i) return null;
  return (
    <span className={`rounded px-1.5 py-0.5 text-[11px] font-semibold whitespace-nowrap ${i.severity === "error" ? "bg-red-soft text-red" : "bg-orange-soft text-orange"} ${className}`} title={i.message}>
      {i.severity === "error" ? "Duplicate" : "Possible duplicate"}
    </span>
  );
}
import { ExportButton, ExportReminder } from "./ExportButton";
import { SendToBooks, type Books } from "./SendToBooks";
import type { ExportCheck } from "@/lib/review";

type Choice = { label: string; format: ExportFormat; template?: string; file?: "csv" | "xlsx"; locked?: boolean };

/** Accounting-software files and saved templates: pick one, then export. Locked choices show what an upgrade adds. */
function MoreExports({ ids, check, templates, integrations }: { ids: string[]; check: ExportCheck; templates: ExportTemplate[]; integrations: boolean }) {
  const choices: Choice[] = [
    ...(["tally", "zoho", "quickbooks", "xero"] as const).map((format) => ({
      format, locked: !integrations, label: { tally: "Tally (XML)", zoho: "Zoho Books", quickbooks: "QuickBooks Online", xero: "Xero" }[format] + (integrations ? "" : " · Pro"),
    })),
    ...templates.flatMap((t) => (["xlsx", "csv"] as const).map((file) => ({ format: "template" as const, template: t.id, file, label: `${t.name} (${file === "xlsx" ? "Excel" : "CSV"})` }))),
  ];
  const [pick, setPick] = useState(choices.findIndex((c) => !c.locked));
  const c = choices[pick];
  return (
    <span className="inline-flex gap-1">
      <select className="input w-auto" value={pick} onChange={(e) => setPick(Number(e.target.value))} aria-label="Other export format">
        {pick < 0 && <option value={-1}>More formats…</option>}
        {choices.map((x, i) => <option key={i} value={i} disabled={x.locked}>{x.label}</option>)}
      </select>
      <ExportButton format={c?.format ?? "tally"} template={c?.template} file={c?.file} ids={ids} disabled={!ids.length || !c || c.locked} check={check} label="Export" />
    </span>
  );
}

const COLUMNS: [SortKey, string][] = [
  ["supplier", "Supplier"], ["number", "Invoice #"], ["date", "Invoice date"], ["uploaded", "Uploaded"], ["deletes", "Deletes in"],
  ["status", "Status"], ["issues", "Issues"], ["file", "File"], ["total", "Total"],
];

export function DocumentsTable({ docs, sort, dir, sortHrefs, empty, days, clients = null, templates = [], integrations = false, books = [] }: {
  docs: Doc[]; sort: SortKey; dir: SortDir; sortHrefs: Record<SortKey, string>; empty?: ReactNode; days: number; clients?: Client[] | null; templates?: ExportTemplate[]; integrations?: boolean; books?: Books[];
}) {
  const router = useRouter();
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState<"delete" | "reprocess" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const sel = selected.filter((id) => docs.some((d) => d.id === id)); // drop ids filtered out of view
  const exportable = docs.filter((d) => sel.includes(d.id) && d.invoice).map((d) => d.id);
  const allOn = docs.length > 0 && sel.length === docs.length;

  const toggle = (id: string) => setSelected((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]));

  const extractedSel = docs.filter((d) => sel.includes(d.id) && d.invoice).length;
  const correctedSel = docs.filter((d) => sel.includes(d.id) && d.review?.corrections.length).length;
  const check = exportCheck(docs.filter((d) => exportable.includes(d.id)));
  const count = `${sel.length} document${sel.length === 1 ? "" : "s"}`;

  async function run(fn: () => Promise<string | null>) {
    setBusy(true);
    setError(null);
    try { setError(await fn()); } catch { setError("Couldn't reach the server. Check your connection and try again."); }
    finally { setBusy(false); setAsking(null); router.refresh(); }
  }
  const remove = () =>
    run(async () => {
      const res = await fetch("/api/documents", { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ids: sel }) });
      if (!res.ok) return "Delete failed. Try again.";
      setSelected([]);
      return null;
    });
  const keep = () => run(() => extendDocuments(sel));
  const fileUnder = (clientId: string) =>
    run(async () => {
      const res = await fetch("/api/documents/client", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ids: sel, clientId: clientId || null }) });
      return res.ok ? null : ((await res.json().catch(() => null))?.error ?? "Couldn't move them. Try again.");
    });
  const clientName = new Map((clients ?? []).map((c) => [c.id, c.name]));
  const reprocess = () =>
    run(async () => {
      const res = await Promise.all(sel.map((id) => fetch(`/api/documents/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "reprocess", discardCorrections: true }) }))); // the dialog warned about them
      const skipped = res.filter((r) => !r.ok).length;
      return skipped ? `${skipped} document${skipped === 1 ? " was" : "s were"} skipped: already processing or no longer there.` : null;
    });

  return (
    <div className="card">
      <div className="flex flex-wrap items-center gap-2 border-b border-line p-3">
        <span className="px-1 text-sm text-muted">{sel.length ? `${sel.length} selected` : "Select documents for bulk actions"}</span>
        <div className="ml-auto flex flex-wrap gap-2">
          <ExportButton format="xlsx" ids={exportable} disabled={!exportable.length} check={check} />
          <ExportButton format="csv" ids={exportable} disabled={!exportable.length} check={check} />
          <MoreExports ids={exportable} check={check} templates={templates} integrations={integrations} />
          {books.length > 0 && <SendToBooks books={books} docs={docs.filter((d) => sel.includes(d.id))} />}
          {clients && clients.length > 0 && (
            <label className="inline-flex items-center gap-1">
              <FolderInput className="size-4 text-muted" aria-hidden /><span className="sr-only">Move selected to client</span>
              <select className="input w-auto" value="" disabled={!sel.length || busy} onChange={(e) => fileUnder(e.target.value === "none" ? "" : e.target.value)}>
                <option value="" disabled>Move to client…</option>
                {clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                <option value="none">Not filed</option>
              </select>
            </label>
          )}
          {days > RETENTION_DAYS && <button className="btn" disabled={!sel.length || busy} onClick={keep} title={`Keep the selected documents ${days} more days from now`}><Clock className="size-4" aria-hidden /> Keep {days} more days</button>}
          <button className="btn" disabled={!sel.length || busy} onClick={() => setAsking("reprocess")}><RotateCw className="size-4" aria-hidden /> Reprocess</button>
          <button className="btn text-red" disabled={!sel.length || busy} onClick={() => setAsking("delete")}><Trash2 className="size-4" aria-hidden /> Delete</button>
        </div>
      </div>
      {sel.length > 0 && <ExportReminder check={check} className="border-b border-line px-4 py-2" />}
      {error && <p role="alert" className="border-b border-line bg-red-soft px-4 py-2 text-sm text-red">{error}</p>}
      <ConfirmDialog open={asking === "delete"} title={`Delete ${count}?`} confirmLabel="Delete" danger busy={busy} onConfirm={remove} onCancel={() => setAsking(null)}>
        The selected documents, their PDFs and any corrections will be permanently deleted. This can&apos;t be undone. Files you already exported are not affected.
      </ConfirmDialog>
      <ConfirmDialog open={asking === "reprocess"} title={`Reprocess ${count}?`} confirmLabel="Reprocess" busy={busy} onConfirm={reprocess} onCancel={() => setAsking(null)}>
        Extraction will run again on the selected documents.
        {extractedSel > 0 && " Their extracted values will be replaced by the new results."}
        {correctedSel > 0 && <strong className="block pt-2 text-ink">{correctedSel === 1 ? "1 of them has" : `${correctedSel} of them have`} corrections you saved. They will be replaced.</strong>}
      </ConfirmDialog>
      {docs.length === 0 ? (
        empty ?? <p className="p-10 text-center text-sm text-muted">No documents match.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-left text-xs text-muted">
              <tr className="border-b border-line">
                <th className="w-10 px-4 py-2.5">
                  <input type="checkbox" aria-label="Select all" checked={allOn} onChange={() => setSelected(allOn ? [] : docs.map((d) => d.id))} className="accent-accent" />
                </th>
                {COLUMNS.map(([key, label]) => (
                  <th key={key} className={`py-2.5 font-medium whitespace-nowrap ${key === "total" ? "px-4 text-right" : "px-3"}`} aria-sort={key !== sort ? undefined : dir === "asc" ? "ascending" : "descending"}>
                    <HoverLink href={sortHrefs[key]} scroll={false} className={`group inline-flex items-center gap-1 hover:text-ink ${key === sort ? "text-ink" : ""}`}>
                      {label}
                      {key !== sort ? <ChevronsUpDown className="size-3.5 opacity-50 group-hover:opacity-100" aria-hidden /> : dir === "asc" ? <ArrowUp className="size-3.5" aria-hidden /> : <ArrowDown className="size-3.5" aria-hidden />}
                      <LinkBusy />
                    </HoverLink>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {docs.map((d) => (
                <tr key={d.id} className={`border-b border-line last:border-0 hover:bg-side ${sel.includes(d.id) ? "bg-accent-soft/60" : ""}`}>
                  <td className="px-4 py-3">
                    <input type="checkbox" aria-label={`Select ${d.fileName}`} checked={sel.includes(d.id)} onChange={() => toggle(d.id)} className="accent-accent" />
                  </td>
                  <td className="min-w-40 px-3 py-3 font-medium">
                    <HoverLink href={`/app/documents/${d.id}`} className="hover:text-accent">{d.invoice?.supplierName ?? (d.status === "failed" ? "Extraction failed" : d.status === "on_hold" ? "Not read yet" : "Extracting…")}</HoverLink>
                    {d.clientId && clientName.has(d.clientId) && <span className="ml-1.5 rounded bg-side px-1.5 py-0.5 text-[11px] font-normal text-muted">{clientName.get(d.clientId)}</span>}
                    {d.error && <div className="max-w-xs truncate text-xs font-normal text-red" title={d.error}>{d.error}</div>}
                    {/* Below xl only this column is visible without scrolling, so status and duplicate flags repeat here. */}
                    <div className="max-w-48 truncate text-xs font-normal text-muted xl:hidden">{d.fileName}</div>
                    <div className="mt-1 flex flex-wrap items-center gap-1 font-normal xl:hidden"><StatusBadge status={d.status} /><DupTag doc={d} /></div>
                    <div className="text-xs font-normal text-muted xl:hidden"><DeletesIn expiresAt={keptUntil(d, days)} prefix="Deletes in " /></div>
                  </td>
                  <td className="px-3 py-3 whitespace-nowrap">{d.invoice?.invoiceNumber ?? "—"}</td>
                  <td className="px-3 py-3 whitespace-nowrap">{shortDate(d.invoice?.invoiceDate)}</td>
                  <td className="px-3 py-3 whitespace-nowrap text-muted">{shortDate(d.createdAt)}</td>
                  <td className="px-3 py-3 whitespace-nowrap text-muted"><DeletesIn expiresAt={keptUntil(d, days)} /></td>
                  <td className="px-3 py-3"><StatusBadge status={d.status} /></td>
                  <td className="px-3 py-3 text-muted">
                    {d.invoice ? d.issues.length || "None" : "—"}
                    <DupTag doc={d} className="ml-1.5" />
                  </td>
                  <td className="px-3 py-3 text-muted">
                    <div className="max-w-44 truncate">{d.fileName}</div>
                    <div className="text-xs">{d.pages} pg · {fileSize(d.size)}</div>
                  </td>
                  <td className="px-4 py-3 text-right whitespace-nowrap tabular-nums">{money(d.invoice?.total, d.invoice?.currency)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

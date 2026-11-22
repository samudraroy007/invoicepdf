"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { RotateCw, Trash2 } from "lucide-react";
import { fileSize, money, shortDate } from "@/lib/format";
import type { Doc } from "@/lib/schema";
import { StatusBadge } from "./bits";
import { ExportButton } from "./ExportButton";

export function DocumentsTable({ docs }: { docs: Doc[] }) {
  const router = useRouter();
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const sel = selected.filter((id) => docs.some((d) => d.id === id)); // drop ids filtered out of view
  const exportable = docs.filter((d) => sel.includes(d.id) && d.invoice).map((d) => d.id);
  const allOn = docs.length > 0 && sel.length === docs.length;

  const toggle = (id: string) => setSelected((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]));

  async function run(fn: () => Promise<unknown>) {
    setBusy(true);
    try { await fn(); } finally { setBusy(false); router.refresh(); }
  }
  const remove = () => {
    if (!confirm(`Delete ${sel.length} document(s) and their PDFs? This cannot be undone.`)) return;
    run(async () => {
      await fetch("/api/documents", { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ids: sel }) });
      setSelected([]);
    });
  };
  const reprocess = () => {
    const extracted = docs.filter((d) => sel.includes(d.id) && d.invoice).length;
    if (extracted && !confirm(`Re-run extraction on ${sel.length} document(s)? Manual corrections on ${extracted} of them will be replaced.`)) return;
    run(async () => {
      const res = await Promise.all(sel.map((id) => fetch(`/api/documents/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "reprocess" }) })));
      const skipped = res.filter((r) => !r.ok).length;
      if (skipped) alert(`${skipped} document(s) were skipped because they are already processing or no longer exist.`);
    });
  };

  return (
    <div className="card">
      <div className="flex flex-wrap items-center gap-2 border-b border-line p-3">
        <span className="px-1 text-sm text-muted">{sel.length ? `${sel.length} selected` : "Select documents for bulk actions"}</span>
        <div className="ml-auto flex flex-wrap gap-2">
          <ExportButton format="xlsx" ids={exportable} disabled={!exportable.length} />
          <ExportButton format="csv" ids={exportable} disabled={!exportable.length} />
          <button className="btn" disabled={!sel.length || busy} onClick={reprocess}><RotateCw className="size-4" /> Reprocess</button>
          <button className="btn text-red" disabled={!sel.length || busy} onClick={remove}><Trash2 className="size-4" /> Delete</button>
        </div>
      </div>
      {docs.length === 0 ? (
        <p className="p-10 text-center text-sm text-muted">No documents match.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-left text-xs text-muted">
              <tr className="border-b border-line">
                <th className="w-10 px-4 py-2.5">
                  <input type="checkbox" aria-label="Select all" checked={allOn} onChange={() => setSelected(allOn ? [] : docs.map((d) => d.id))} className="accent-violet" />
                </th>
                <th className="px-3 py-2.5 font-medium">Supplier</th>
                <th className="px-3 py-2.5 font-medium">Invoice #</th>
                <th className="px-3 py-2.5 font-medium">Invoice date</th>
                <th className="px-3 py-2.5 font-medium">Uploaded</th>
                <th className="px-3 py-2.5 font-medium">Status</th>
                <th className="px-3 py-2.5 font-medium">Issues</th>
                <th className="px-3 py-2.5 font-medium">File</th>
                <th className="px-4 py-2.5 text-right font-medium">Total</th>
              </tr>
            </thead>
            <tbody>
              {docs.map((d) => (
                <tr key={d.id} className={`border-b border-line last:border-0 hover:bg-side ${sel.includes(d.id) ? "bg-violet-soft/60" : ""}`}>
                  <td className="px-4 py-3">
                    <input type="checkbox" aria-label={`Select ${d.fileName}`} checked={sel.includes(d.id)} onChange={() => toggle(d.id)} className="accent-violet" />
                  </td>
                  <td className="px-3 py-3 font-medium">
                    <Link href={`/app/documents/${d.id}`} className="hover:text-violet">{d.invoice?.supplierName ?? (d.status === "failed" ? "Extraction failed" : "Extracting…")}</Link>
                    {d.error && <div className="max-w-xs truncate text-xs font-normal text-red" title={d.error}>{d.error}</div>}
                  </td>
                  <td className="px-3 py-3 whitespace-nowrap">{d.invoice?.invoiceNumber ?? "—"}</td>
                  <td className="px-3 py-3 whitespace-nowrap">{shortDate(d.invoice?.invoiceDate)}</td>
                  <td className="px-3 py-3 whitespace-nowrap text-muted">{shortDate(d.createdAt)}</td>
                  <td className="px-3 py-3"><StatusBadge status={d.status} /></td>
                  <td className="px-3 py-3 text-muted">{d.invoice ? d.issues.length || "None" : "—"}</td>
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

"use client";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { AlertTriangle, CheckCircle2, Plus, Save, X } from "lucide-react";
import type { Doc, Invoice, LineItem } from "@/lib/schema";
import { ExportButton } from "./ExportButton";

type Kind = "text" | "number" | "area";
type Field = [keyof Invoice, string, Kind?];

const GROUPS: [string, Field[]][] = [
  ["Invoice", [["invoiceNumber", "Invoice #"], ["invoiceDate", "Invoice date (YYYY-MM-DD)"], ["dueDate", "Due date (YYYY-MM-DD)"], ["currency", "Currency"], ["poNumber", "PO number"], ["paymentTerms", "Payment terms"]]],
  ["Supplier", [["supplierName", "Name"], ["supplierTaxId", "Tax ID"], ["supplierAddress", "Address", "area"]]],
  ["Customer", [["customerName", "Name"], ["customerTaxId", "Tax ID"], ["customerAddress", "Address", "area"]]],
  ["Amounts", [["subtotal", "Subtotal", "number"], ["discount", "Discount", "number"], ["taxAmount", "Tax", "number"], ["total", "Total", "number"], ["amountPaid", "Amount paid", "number"], ["amountDue", "Amount due", "number"]]],
  ["Other", [["bankDetails", "Bank details", "area"], ["notes", "Notes", "area"]]],
];

const LINE_COLS: [keyof LineItem, string, Kind][] = [
  ["description", "Description", "text"], ["sku", "SKU", "text"], ["quantity", "Qty", "number"], ["unit", "Unit", "text"],
  ["unitPrice", "Unit price", "number"], ["taxRate", "Tax %", "number"], ["taxAmount", "Tax", "number"], ["lineTotal", "Line total", "number"],
];

// Empty input means "not on the document" (null), which is different from 0.
const parse = (v: string, kind: Kind) => (v.trim() === "" ? null : kind === "number" ? (Number.isNaN(Number(v)) ? null : Number(v)) : v);
const show = (v: unknown) => (v === null || v === undefined ? "" : String(v));

export function InvoiceEditor({ doc }: { doc: Doc }) {
  const router = useRouter();
  const [inv, setInv] = useState<Invoice>(doc.invoice!);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const issuesFor = (field: string) => doc.issues.filter((i) => i.field === field);
  const flagged = (field: string) => issuesFor(field).length > 0;

  const set = (field: keyof Invoice, value: unknown) => {
    // Editing a field counts as verifying it.
    setInv((p) => ({ ...p, [field]: value, uncertainFields: p.uncertainFields.filter((f) => f !== field) }));
    setDirty(true);
  };
  const setLine = (i: number, field: keyof LineItem, value: unknown) => {
    setInv((p) => ({ ...p, lineItems: p.lineItems.map((l, k) => (k === i ? { ...l, [field]: value } : l)) }));
    setDirty(true);
  };
  const addLine = () => {
    setInv((p) => ({ ...p, lineItems: [...p.lineItems, { description: null, sku: null, quantity: null, unit: null, unitPrice: null, discount: null, taxRate: null, taxAmount: null, lineTotal: null, sourcePage: null }] }));
    setDirty(true);
  };
  const removeLine = (i: number) => {
    setInv((p) => ({ ...p, lineItems: p.lineItems.filter((_, k) => k !== i) }));
    setDirty(true);
  };

  async function patch(body: object) {
    setSaving(true);
    setError(null);
    const res = await fetch(`/api/documents/${doc.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    setSaving(false);
    if (!res.ok) return setError((await res.json().catch(() => null))?.error ?? "Save failed");
    setDirty(false);
    router.refresh();
  }

  const fieldClass = (field: string) => `input ${flagged(field) ? "border-orange bg-orange-soft/50" : ""}`;

  return (
    <div className="space-y-4">
      <div className="card flex flex-wrap items-center gap-2 p-3">
        <span className="px-1 text-sm text-muted">{dirty ? "Unsaved changes" : doc.issues.length ? `${doc.issues.length} item${doc.issues.length === 1 ? "" : "s"} to check` : "All checks passed"}</span>
        <div className="ml-auto flex flex-wrap gap-2">
          <ExportButton format="xlsx" ids={[doc.id]} disabled={dirty} title={dirty ? "Save your changes before exporting" : undefined} />
          <ExportButton format="csv" ids={[doc.id]} disabled={dirty} title={dirty ? "Save your changes before exporting" : undefined} />
          {doc.status === "needs_review" && !dirty && (
            <button className="btn" disabled={saving} onClick={() => patch({ action: "review" })}><CheckCircle2 className="size-4" /> Mark reviewed</button>
          )}
          <button className="btn-primary" disabled={!dirty || saving} onClick={() => patch({ invoice: inv })}><Save className="size-4" /> {saving ? "Saving…" : "Save"}</button>
        </div>
      </div>
      {error && <div role="alert" className="rounded-lg bg-red-soft px-3 py-2 text-sm text-red">{error}</div>}

      {doc.issues.length > 0 && (
        <div className="card border-orange/30 bg-orange-soft/40 p-4">
          <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold text-orange"><AlertTriangle className="size-4" /> Check before exporting</h2>
          <ul className="space-y-1 text-sm">
            {doc.issues.map((i, k) => (
              <li key={k} className="flex gap-2">
                <span className={`mt-1.5 size-1.5 shrink-0 rounded-full ${i.severity === "error" ? "bg-red" : "bg-orange"}`} />
                <span><span className="font-medium">{label(i.field)}</span>: {i.message}{i.page ? ` (page ${i.page})` : ""}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-4 px-1 text-xs text-muted" aria-label="Legend">
        <span className="flex items-center gap-1.5"><span className="size-3 rounded border border-line bg-panel" /> Extracted value</span>
        <span className="flex items-center gap-1.5"><span className="size-3 rounded border border-orange bg-orange-soft" /> Flagged: check against the PDF</span>
        <span>Empty = not found on the document (never shown as 0)</span>
      </div>

      <div className="card divide-y divide-line">
        {GROUPS.map(([group, fields]) => (
          <section key={group} className="p-4" aria-label={group}>
            <h2 className="mb-3 text-sm font-semibold">{group}</h2>
            <div className="grid gap-3 sm:grid-cols-2">
              {fields.map(([field, text, kind = "text"]) => (
                <label key={field} className={`text-xs text-muted ${kind === "area" ? "sm:col-span-2" : ""}`}>
                  <span className="mb-1 flex items-center gap-1">{text}{flagged(field) && <AlertTriangle className="size-3 text-orange" aria-label="flagged" />}</span>
                  {kind === "area" ? (
                    <textarea rows={2} className={fieldClass(field)} value={show(inv[field])} onChange={(e) => set(field, parse(e.target.value, "text"))} />
                  ) : (
                    <input type={kind === "number" ? "number" : "text"} step="any" className={`${fieldClass(field)} ${kind === "number" ? "tabular-nums" : ""}`} value={show(inv[field])} onChange={(e) => set(field, parse(e.target.value, kind))} />
                  )}
                </label>
              ))}
            </div>
          </section>
        ))}
      </div>

      <section className="card">
        <div className="flex items-center border-b border-line p-4">
          <h2 className="text-sm font-semibold">Line items <span className="font-normal text-muted">({inv.lineItems.length})</span></h2>
          <button className="btn ml-auto" onClick={addLine}><Plus className="size-4" /> Add line</button>
        </div>
        {flagged("lineItems") && <p className="border-b border-line bg-orange-soft/50 px-4 py-2 text-xs text-orange">{issuesFor("lineItems")[0].message}</p>}
        <div className="overflow-x-auto">
          <table className="w-full min-w-[760px] text-sm">
            <thead className="text-left text-xs text-muted">
              <tr className="border-b border-line">
                {LINE_COLS.map(([, text, kind]) => <th key={text} className={`px-2 py-2 font-medium ${kind === "number" ? "text-right" : ""}`}>{text}</th>)}
                <th className="w-8" />
              </tr>
            </thead>
            <tbody>
              {inv.lineItems.map((l, i) => (
                <tr key={i} className={`border-b border-line last:border-0 ${flagged(`lineItems.${i}.lineTotal`) ? "bg-orange-soft/60" : ""}`}>
                  {LINE_COLS.map(([field, text, kind]) => (
                    <td key={field} className="p-1">
                      <input
                        aria-label={`${text}, line ${i + 1}`}
                        type={kind === "number" ? "number" : "text"}
                        step="any"
                        className={`input border-transparent bg-transparent hover:border-line ${kind === "number" ? "text-right tabular-nums" : ""} ${field === "description" ? "min-w-48" : ""}`}
                        value={show(l[field])}
                        onChange={(e) => setLine(i, field, parse(e.target.value, kind))}
                      />
                    </td>
                  ))}
                  <td className="p-1">
                    <button className="rounded p-1 text-muted hover:bg-red-soft hover:text-red" aria-label={`Remove line ${i + 1}`} onClick={() => removeLine(i)}><X className="size-4" /></button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

const LABELS: Record<string, string> = Object.fromEntries(
  GROUPS.flatMap(([g, f]) => f.map(([k, t]) => [k, ["Supplier", "Customer"].includes(g) ? `${g} ${t.toLowerCase()}` : t.replace(/ \(.*\)/, "")])),
);
const label = (field: string) => LABELS[field] ?? (field.startsWith("lineItems") ? "Line items" : field);

"use client";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, CircleAlert, ExternalLink, FileSearch, Pencil, Plus, Save, Undo2, X } from "lucide-react";
import { money, shortDate } from "@/lib/format";
import { exportCheck, issueKind } from "@/lib/review";
import type { Doc, Invoice, Issue, IssueKind, LineItem } from "@/lib/schema";
import { ExportButton, ExportReminder } from "./ExportButton";

type Kind = "text" | "number" | "area";
type Field = [keyof Invoice, string, Kind?];

const GROUPS: [string, Field[]][] = [
  ["Invoice", [["invoiceNumber", "Invoice #"], ["invoiceDate", "Invoice date (YYYY-MM-DD)"], ["dueDate", "Due date (YYYY-MM-DD)"], ["currency", "Currency"], ["poNumber", "PO number"], ["paymentTerms", "Payment terms"]]],
  ["Supplier", [["supplierName", "Name"], ["supplierTaxId", "Tax ID"], ["supplierAddress", "Address", "area"]]],
  ["Customer", [["customerName", "Name"], ["customerTaxId", "Tax ID"], ["customerAddress", "Address", "area"]]],
  ["Amounts", [["subtotal", "Subtotal", "number"], ["discount", "Discount", "number"], ["taxAmount", "Tax", "number"], ["total", "Total", "number"], ["amountPaid", "Amount paid", "number"], ["amountDue", "Amount due", "number"]]],
  ["Other", [["bankDetails", "Bank details", "area"], ["notes", "Notes", "area"]]],
];

/** Read-only summary of the saved values a reviewer checks first. */
const KEY_FIELDS: [keyof Invoice, string, "money"?][] = [
  ["supplierName", "Supplier"], ["customerName", "Customer"], ["invoiceNumber", "Invoice #"], ["invoiceDate", "Invoice date"],
  ["dueDate", "Due date"], ["currency", "Currency"], ["subtotal", "Subtotal", "money"], ["taxAmount", "Tax", "money"], ["total", "Total", "money"],
];

const LINE_COLS: [keyof LineItem, string, Kind][] = [
  ["description", "Description", "text"], ["sku", "SKU", "text"], ["hsnCode", "HSN/SAC", "text"], ["quantity", "Qty", "number"], ["unit", "Unit", "text"],
  ["unitPrice", "Unit price", "number"], ["taxRate", "Tax %", "number"], ["taxAmount", "Tax", "number"], ["lineTotal", "Line total", "number"],
];

// Empty input means "not on the document" (null), which is different from 0.
const parse = (v: string, kind: Kind) => (v.trim() === "" ? null : kind === "number" ? (Number.isNaN(Number(v)) ? null : Number(v)) : v);
const show = (v: unknown) => (v === null || v === undefined ? "" : String(v));

// Survives the remount that follows a save (the page re-renders with a new updatedAt), so the confirmation stays visible.
let savedFlash: { id: string; at: number; text: string } | null = null;

const KIND_LABEL: Record<IssueKind, string> = {
  missing: "Missing", uncertain: "Uncertain", mismatch: "Doesn't add up", invalid: "Invalid", ambiguous: "Possible misread",
  duplicate: "Duplicate", quality: "Document quality",
};
const kindLabel = (i: Issue) => (issueKind(i) === "duplicate" && i.severity === "warning" ? "Possible duplicate" : KIND_LABEL[issueKind(i)]);
const tone = (i: Issue) => (i.severity === "error" ? "bg-red-soft text-red" : issueKind(i) === "missing" ? "bg-side text-muted" : "bg-orange-soft text-orange");

/**
 * Shows a page of the original PDF in the preview. Extraction reports page numbers for line items (AI mode only),
 * not positions on the page, so this opens the page rather than highlighting a value.
 */
function showPage(docId: string, page: number) {
  const frame = document.getElementById("pdf-preview") as HTMLIFrameElement | null;
  if (!frame) return;
  frame.src = `/api/documents/${docId}/file?p=${page}#page=${page}`; // query forces a reload so the viewer jumps
  const r = frame.getBoundingClientRect();
  if (r.bottom < 0 || r.top > innerHeight) frame.scrollIntoView({ behavior: "smooth", block: "start" });
}

/** Scroll to and focus the input for an issue's field, whichever layout (table or mobile cards) is visible. */
function focusField(field: string) {
  const line = field.match(/^lineItems\.(\d+)\.(\w+)$/);
  const ids = line ? [`f-line-${line[1]}-${line[2]}`, `m-line-${line[1]}-${line[2]}`] : field === "lineItems" ? ["line-items"] : [`f-${field}`];
  const el = ids.map((id) => document.getElementById(id)).find((e) => e && e.offsetParent !== null);
  el?.scrollIntoView({ block: "center", behavior: "smooth" });
  el?.focus({ preventScroll: true });
}

export function InvoiceEditor({ doc }: { doc: Doc }) {
  const router = useRouter();
  const saved = doc.invoice!;
  const [inv, setInv] = useState<Invoice>(saved);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Only the editor that mounted after the save reads (and then clears) the confirmation.
  const [flashText] = useState(() => (savedFlash?.id === doc.id && Date.now() - savedFlash.at < 10_000 ? savedFlash.text : null));
  const [justSaved, setJustSaved] = useState<string | null>(flashText);
  useEffect(() => {
    if (flashText) savedFlash = null;
  }, [flashText]);
  useEffect(() => {
    if (!justSaved) return;
    const t = setTimeout(() => setJustSaved(null), 6000);
    return () => clearTimeout(t);
  }, [justSaved]);

  // Unsaved corrections would be lost on navigation.
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    addEventListener("beforeunload", warn);
    return () => removeEventListener("beforeunload", warn);
  }, [dirty]);

  const issuesFor = (field: string) => doc.issues.filter((i) => i.field === field);
  const flagged = (field: string) => issuesFor(field).length > 0;
  const reviewedAt = doc.review?.reviewedAt ?? null;
  const correction = (field: string) => doc.review?.corrections.findLast((c) => c.field === field);
  const check = exportCheck([doc]);
  const sortedIssues = [...doc.issues].sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "error" ? -1 : 1));
  const lineFlagged = (i: number) => doc.issues.some((x) => x.field.startsWith(`lineItems.${i}.`));

  const edit = (next: (p: Invoice) => Invoice) => {
    setInv(next);
    setDirty(true);
    setJustSaved(null);
  };
  // Editing a field counts as verifying it.
  const set = (field: keyof Invoice, value: unknown) => edit((p) => ({ ...p, [field]: value, uncertainFields: p.uncertainFields.filter((f) => f !== field) }));
  const setLine = (i: number, field: keyof LineItem, value: unknown) => edit((p) => ({ ...p, lineItems: p.lineItems.map((l, k) => (k === i ? { ...l, [field]: value } : l)) }));
  const addLine = () => edit((p) => ({ ...p, lineItems: [...p.lineItems, { description: null, sku: null, quantity: null, unit: null, unitPrice: null, discount: null, taxRate: null, taxAmount: null, lineTotal: null, sourcePage: null, hsnCode: null }] }));
  const removeLine = (i: number) => edit((p) => ({ ...p, lineItems: p.lineItems.filter((_, k) => k !== i) }));
  const discard = () => { setInv(saved); setDirty(false); setError(null); };

  async function patch(body: object) {
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(`/api/documents/${doc.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      if (!res.ok) {
        const msg = (await res.json().catch(() => null))?.error;
        setError(res.status === 404 ? "This document no longer exists. It may have been deleted." : `Not saved. ${msg ?? "The server couldn't save your changes."} Your edits are still here; try again.`);
        return;
      }
      setDirty(false);
      const text = "action" in body ? "Marked as reviewed" : "Changes saved";
      savedFlash = { id: doc.id, at: Date.now(), text }; // read by the editor that mounts after refresh
      setJustSaved(text);
      router.refresh();
    } catch {
      setError("Not saved. Couldn't reach the server. Check your connection; your edits are still here.");
    } finally {
      setSaving(false);
    }
  }

  const fieldClass = (field: string) => `input ${flagged(field) ? "border-orange bg-orange-soft/50" : ""}`;
  const exportHint = dirty ? "Save your changes before exporting" : undefined;

  return (
    <div className="space-y-4">
      {/* Action bar stays in reach while scrolling through long invoices. */}
      <div className="card sticky top-2 z-20 flex flex-wrap items-center gap-2 p-3 shadow-sm">
        <span role="status" className="flex min-w-0 items-center gap-1.5 px-1 text-sm">
          {dirty ? <><Pencil className="size-4 text-orange" aria-hidden /><span className="text-orange">Unsaved changes</span></>
            : justSaved ? <><CheckCircle2 className="size-4 text-green" aria-hidden /><span className="text-green">{justSaved}</span></>
            : reviewedAt ? <><CheckCircle2 className="size-4 text-green" aria-hidden /><span className="text-green">Reviewed {shortDate(reviewedAt)}{doc.issues.length > 0 && ` · ${doc.issues.length} flag${doc.issues.length === 1 ? "" : "s"} accepted`}</span></>
            : doc.issues.length ? <span className="text-muted">{doc.issues.length} item{doc.issues.length === 1 ? "" : "s"} to check</span>
            : <span className="text-muted">No problems found · not yet reviewed</span>}
        </span>
        <div className="ml-auto flex flex-wrap gap-2">
          {dirty && <button type="button" className="btn" disabled={saving} onClick={discard}><Undo2 className="size-4" aria-hidden /> Discard</button>}
          {!reviewedAt && !dirty && (
            <button type="button" className="btn" disabled={saving} onClick={() => patch({ action: "review" })} title="Confirm you've checked the values against the PDF"><CheckCircle2 className="size-4" aria-hidden /> Mark reviewed</button>
          )}
          <ExportButton format="xlsx" ids={[doc.id]} disabled={dirty} title={exportHint} check={check} />
          <ExportButton format="csv" ids={[doc.id]} disabled={dirty} title={exportHint} check={check} />
          <button type="button" className="btn-primary" disabled={!dirty || saving} onClick={() => patch({ invoice: inv })}>
            <Save className="size-4" aria-hidden /> {saving ? "Saving…" : "Save changes"}
          </button>
        </div>
      </div>
      {error && <div role="alert" className="flex gap-2 rounded-lg bg-red-soft px-3 py-2 text-sm text-red"><CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />{error}</div>}
      <ExportReminder className="px-1" />

      <section className="card p-4" aria-labelledby="key-details">
        <h2 id="key-details" className="mb-3 text-sm font-semibold">Key details <span className="font-normal text-muted">(saved values)</span></h2>
        <dl className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3">
          {KEY_FIELDS.map(([field, label, kind]) => {
            const v = saved[field] as string | number | null;
            const first = issuesFor(field)[0];
            const fixed = correction(field);
            return (
              <div key={field} className="min-w-0">
                <dt className="flex flex-wrap items-center gap-1 text-xs text-muted">
                  {label}
                  {first && reviewedAt && first.severity !== "error" ? <Chip className="bg-green-soft text-green" title="Flag accepted when the invoice was reviewed">Reviewed</Chip>
                    : first ? <Chip className={tone(first)}>{first.severity === "error" ? "Error" : issueKind(first) === "missing" ? "Missing" : "Needs attention"}</Chip>
                    : fixed ? <Chip className="bg-violet-soft text-violet" title={`Extracted as: ${fixed.from ?? "not found"}`}>Corrected</Chip>
                    : reviewedAt ? <Chip className="bg-green-soft text-green">Verified</Chip> : null}
                </dt>
                <dd className={`truncate text-sm ${v === null ? "text-muted italic" : "font-medium"} ${kind ? "tabular-nums" : ""}`} title={v === null ? undefined : String(v)}>
                  {v === null ? "Not found" : kind ? money(v as number, saved.currency) : v}
                </dd>
                {first && issueKind(first) !== "missing" && <dd className="mt-0.5 line-clamp-2 text-xs text-muted">{first.message}</dd>}
              </div>
            );
          })}
        </dl>
        {!reviewedAt && <p className="mt-3 text-xs text-muted">Values without a flag passed the automatic checks but haven&apos;t been verified against the PDF yet.</p>}
      </section>

      {doc.issues.length > 0 && (
        <section className={`card p-4 ${reviewedAt ? "" : "border-orange/30 bg-orange-soft/40"}`} aria-labelledby="issues">
          <h2 id="issues" className={`mb-2 flex items-center gap-2 text-sm font-semibold ${reviewedAt ? "text-muted" : "text-orange"}`}>
            <AlertTriangle className="size-4" aria-hidden /> {reviewedAt ? `Flags accepted when reviewed (${doc.issues.length})` : `Needs attention (${doc.issues.length})`}
          </h2>
          <ul className="space-y-1 text-sm">
            {sortedIssues.map((i, k) => (
              <li key={k} className="flex flex-wrap items-start gap-1">
                {/* Narrow screens: label above the message and actions on their own line, so the text keeps its width. */}
                <button type="button" className="flex min-w-0 flex-1 basis-64 flex-col items-start gap-1 rounded-md px-1 py-1 text-left hover:bg-orange-soft sm:flex-row sm:gap-2" onClick={() => focusField(i.field)}>
                  <span className={`mt-0.5 shrink-0 rounded px-1.5 text-[11px] font-semibold whitespace-nowrap ${tone(i)}`}>{kindLabel(i)}</span>
                  <span className="min-w-0"><span className="font-medium">{label(i.field)}</span>: {i.message}</span>
                </button>
                {i.relatedId && (
                  // New tab: following it here would drop unsaved edits without the beforeunload warning.
                  <a href={`/app/documents/${i.relatedId}`} target="_blank" rel="noopener" className="btn shrink-0 px-2 py-1 text-xs" aria-label="Compare with the matching document (opens in a new tab)">
                    <ExternalLink className="size-3.5" aria-hidden /> Compare
                  </a>
                )}
                {i.page && (
                  <button type="button" className="btn shrink-0 px-2 py-1 text-xs" onClick={() => showPage(doc.id, i.page!)} title="Show this page of the original PDF">
                    <FileSearch className="size-3.5" aria-hidden /> p. {i.page}
                  </button>
                )}
              </li>
            ))}
          </ul>
          <p className="mt-2 text-xs text-muted">Select an item to jump to the field. Fix it and save, or mark the invoice reviewed if it&apos;s correct as printed.
            {doc.issues.some((i) => issueKind(i) === "duplicate") && " Duplicates are never removed automatically: compare the two, then delete the extra copy or mark this one reviewed if both are genuine."}</p>
        </section>
      )}

      <div className="card divide-y divide-line">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 p-4">
          <h2 className="flex items-center gap-2 text-sm font-semibold"><Pencil className="size-4 text-muted" aria-hidden /> Edit extracted data</h2>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted" aria-label="Legend">
            <span className="flex items-center gap-1.5"><span className="size-3 rounded border border-orange bg-orange-soft" /> Flagged: check against the PDF</span>
            <span className="flex items-center gap-1.5"><Chip className="bg-violet-soft text-violet">Corrected</Chip> changed by you</span>
            <span>Empty = not on the document (not the same as 0)</span>
          </div>
        </div>
        {GROUPS.map(([group, fields]) => (
          <section key={group} className="p-4" aria-label={group}>
            <h3 className="mb-3 text-sm font-semibold">{group}</h3>
            <div className="grid gap-3 sm:grid-cols-2">
              {fields.map(([field, text, kind = "text"]) => (
                <label key={field} htmlFor={`f-${field}`} className={`text-xs text-muted ${kind === "area" ? "sm:col-span-2" : ""}`}>
                  <span className="mb-1 flex items-center gap-1">
                    {text}{flagged(field) && <AlertTriangle className="size-3 text-orange" aria-label="flagged" />}
                    {correction(field) && <Chip className="bg-violet-soft text-violet" title={`Extracted as: ${correction(field)!.from ?? "not found"}`}>Corrected</Chip>}
                  </span>
                  {kind === "area" ? (
                    <textarea id={`f-${field}`} rows={2} className={fieldClass(field)} placeholder="Not found" value={show(inv[field])} onChange={(e) => set(field, parse(e.target.value, "text"))} />
                  ) : (
                    <input id={`f-${field}`} type={kind === "number" ? "number" : "text"} inputMode={kind === "number" ? "decimal" : undefined} step="any" className={`${fieldClass(field)} ${kind === "number" ? "tabular-nums" : ""}`} placeholder="Not found" value={show(inv[field])} onChange={(e) => set(field, parse(e.target.value, kind))} />
                  )}
                </label>
              ))}
            </div>
          </section>
        ))}
      </div>

      <section className="card" aria-labelledby="line-items">
        <div className="flex items-center gap-2 border-b border-line p-4">
          <h2 id="line-items" tabIndex={-1} className="text-sm font-semibold outline-none">Line items <span className="font-normal text-muted">({inv.lineItems.length})</span></h2>
          <button type="button" className="btn ml-auto" onClick={addLine}><Plus className="size-4" aria-hidden /> Add line</button>
        </div>
        {flagged("lineItems") && <p className="border-b border-line bg-orange-soft/50 px-4 py-2 text-xs text-orange">{issuesFor("lineItems")[0].message}</p>}
        {inv.lineItems.length === 0 && <p className="p-6 text-center text-sm text-muted">No line items were found. Add them if the invoice has any.</p>}

        {/* Phones: one card per line, full-width fields. */}
        <ol className="divide-y divide-line sm:hidden">
          {inv.lineItems.map((l, i) => (
            <li key={i} className={`p-4 ${lineFlagged(i) ? "bg-orange-soft/60" : ""}`}>
              <div className="mb-2 flex items-center">
                <span className="text-xs font-semibold text-muted">Line {i + 1}</span>
                {l.sourcePage && <button type="button" className="ml-2 text-xs text-violet hover:underline" onClick={() => showPage(doc.id, l.sourcePage!)}>p. {l.sourcePage}</button>}
                <button type="button" className="ml-auto flex min-h-10 items-center gap-1 rounded-lg px-3 text-xs text-muted hover:bg-red-soft hover:text-red" aria-label={`Remove line ${i + 1}`} onClick={() => removeLine(i)}><X className="size-4" aria-hidden /> Remove</button>
              </div>
              <div className="grid grid-cols-2 gap-2">
                {LINE_COLS.map(([field, text, kind]) => (
                  <label key={field} className={`text-xs text-muted ${field === "description" ? "col-span-2" : ""}`}>
                    {text}
                    <input id={`m-line-${i}-${field}`} type={kind === "number" ? "number" : "text"} inputMode={kind === "number" ? "decimal" : undefined} step="any" className={`input mt-1 ${kind === "number" ? "tabular-nums" : ""}`} value={show(l[field])} onChange={(e) => setLine(i, field, parse(e.target.value, kind))} />
                  </label>
                ))}
              </div>
            </li>
          ))}
        </ol>

        {/* Larger screens: table that scrolls inside its card, with the header row kept visible. */}
        {inv.lineItems.length > 0 && (
          <div className="hidden max-h-[32rem] overflow-auto sm:block">
            <table className="w-full min-w-[820px] text-sm">
              <thead className="sticky top-0 z-10 bg-panel text-left text-xs text-muted shadow-[0_1px_0_var(--color-line)]">
                <tr>
                  <th scope="col" className="w-10 px-3 py-2 font-medium">#</th>
                  {LINE_COLS.map(([, text, kind]) => <th key={text} scope="col" className={`px-2 py-2 font-medium ${kind === "number" ? "text-right" : ""}`}>{text}</th>)}
                  <th className="w-10"><span className="sr-only">Remove</span></th>
                </tr>
              </thead>
              <tbody>
                {inv.lineItems.map((l, i) => (
                  <tr key={i} className={`border-b border-line last:border-0 ${lineFlagged(i) ? "bg-orange-soft/60" : ""}`}>
                    <td className="px-3 text-xs text-muted tabular-nums">
                      {i + 1}
                      {l.sourcePage && <button type="button" className="block text-violet hover:underline" title="Show this page of the original PDF" onClick={() => showPage(doc.id, l.sourcePage!)}>p.{l.sourcePage}</button>}
                    </td>
                    {LINE_COLS.map(([field, text, kind]) => (
                      <td key={field} className="p-1">
                        <input
                          id={`f-line-${i}-${field}`}
                          aria-label={`${text}, line ${i + 1}`}
                          type={kind === "number" ? "number" : "text"}
                          step="any"
                          className={`input border-transparent bg-transparent hover:border-line ${kind === "number" ? "min-w-20 text-right tabular-nums" : ""} ${field === "description" ? "min-w-56" : ""}`}
                          value={show(l[field])}
                          onChange={(e) => setLine(i, field, parse(e.target.value, kind))}
                        />
                      </td>
                    ))}
                    <td className="p-1">
                      <button type="button" className="grid size-8 place-items-center rounded-lg text-muted hover:bg-red-soft hover:text-red" aria-label={`Remove line ${i + 1}`} onClick={() => removeLine(i)}><X className="size-4" aria-hidden /></button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

function Chip({ children, className, title }: { children: React.ReactNode; className: string; title?: string }) {
  return <span className={`rounded px-1.5 py-px text-[10px] font-semibold ${className}`} title={title}>{children}</span>;
}

const LABELS: Record<string, string> = Object.fromEntries(
  GROUPS.flatMap(([g, f]) => f.map(([k, t]) => [k, ["Supplier", "Customer"].includes(g) ? `${g} ${t.toLowerCase()}` : t.replace(/ \(.*\)/, "")])),
);
const label = (field: string) => {
  const line = field.match(/^lineItems\.(\d+)\./);
  if (field === "document") return "Document";
  if (field === "handwriting") return "Handwriting";
  return LABELS[field] ?? (line ? `Line ${Number(line[1]) + 1}` : field.startsWith("lineItems") ? "Line items" : field);
};

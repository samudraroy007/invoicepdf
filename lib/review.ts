// Review bookkeeping shared by the API and the UI. Pure functions only.
import type { Correction, Doc, Invoice, Issue, IssueKind } from "./schema.ts";

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** Field-level differences between two versions of an invoice, e.g. "total" or "lineItems.2.unitPrice". */
export function diffInvoices(before: Invoice, after: Invoice, at: string): Correction[] {
  const out: Correction[] = [];
  for (const k of Object.keys(after) as (keyof Invoice)[]) {
    if (k === "lineItems" || k === "uncertainFields") continue;
    if (!same(before[k], after[k])) out.push({ field: k, from: before[k] ?? null, to: after[k] ?? null, at });
  }
  const n = Math.max(before.lineItems.length, after.lineItems.length);
  for (let i = 0; i < n; i++) {
    const a = before.lineItems[i], b = after.lineItems[i];
    if (!a || !b) out.push({ field: `lineItems.${i}`, from: a ?? null, to: b ?? null, at });
    else for (const k of Object.keys(b) as (keyof typeof b)[]) if (!same(a[k], b[k])) out.push({ field: `lineItems.${i}.${k}`, from: a[k], to: b[k], at });
  }
  return out;
}

export const MAX_CORRECTIONS = 500;

/** Older stored issues have no kind; infer one from the message. */
export function issueKind(i: Issue): IssueKind {
  if (i.kind) return i.kind;
  if (/not found/i.test(i.message)) return "missing";
  if (/confidence|uncertain/i.test(i.message)) return "uncertain";
  if (/duplicate/i.test(i.message)) return "duplicate";
  if (/valid/i.test(i.message)) return "invalid";
  return i.severity === "error" ? "mismatch" : "uncertain";
}

/** Errors (totals that don't reconcile, missing total, invalid dates) are the problems worth stopping an export for. */
export const criticalIssues = (d: Pick<Doc, "issues">) => d.issues.filter((i) => i.severity === "error");

/**
 * What an export of these documents would include that nobody has confirmed. Errors on an invoice someone marked
 * reviewed count as accepted (the export file still lists them).
 */
export function exportCheck(docs: Pick<Doc, "invoice" | "issues" | "review">[]) {
  const withData = docs.filter((d) => d.invoice);
  return {
    count: withData.length,
    critical: withData.filter((d) => !d.review?.reviewedAt && criticalIssues(d).length > 0).length,
    unreviewed: withData.filter((d) => !d.review?.reviewedAt).length,
  };
}
export type ExportCheck = ReturnType<typeof exportCheck>;

import type { Invoice, Issue } from "./schema.ts";

const cents = (n: number) => Math.round(n * 100);
// Allow 1 cent of rounding drift.
const differs = (a: number, b: number) => Math.abs(cents(a) - cents(b)) > 1;
const fmt = (n: number) => n.toFixed(2);
const isIsoDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));

const REQUIRED: (keyof Invoice)[] = ["supplierName", "invoiceNumber", "invoiceDate", "currency", "total"];

/** Flags inconsistencies. Never changes the invoice. */
export function validateInvoice(
  inv: Invoice,
  others: { supplierName: string | null; invoiceNumber: string | null }[] = [],
): Issue[] {
  const issues: Issue[] = [];
  const add = (field: string, message: string, severity: Issue["severity"] = "warning", page?: number | null) =>
    issues.push({ field, message, severity, page });

  for (const f of REQUIRED) if (inv[f] === null || inv[f] === "") add(f, "Not found on document");
  for (const f of inv.uncertainFields) add(f, "Low confidence, please verify");

  for (const f of ["invoiceDate", "dueDate"] as const) {
    const v = inv[f];
    if (v && !isIsoDate(v)) add(f, `"${v}" is not a valid YYYY-MM-DD date`, "error");
  }
  if (inv.invoiceDate && inv.dueDate && isIsoDate(inv.invoiceDate) && isIsoDate(inv.dueDate) && inv.dueDate < inv.invoiceDate)
    add("dueDate", "Due date is before invoice date");

  const { subtotal, discount, taxAmount, total, amountPaid, amountDue } = inv;
  if (subtotal !== null && total !== null) {
    const expected = subtotal - (discount ?? 0) + (taxAmount ?? 0);
    if (differs(expected, total))
      add("total", `Subtotal − discount + tax = ${fmt(expected)}, but total is ${fmt(total)}`, "error");
  }
  if (total !== null && amountDue !== null && differs(total - (amountPaid ?? 0), amountDue))
    add("amountDue", `Total − paid = ${fmt(total - (amountPaid ?? 0))}, but amount due is ${fmt(amountDue)}`);

  const lineTotals = inv.lineItems.map((l) => l.lineTotal).filter((n): n is number => n !== null);
  if (lineTotals.length && lineTotals.length === inv.lineItems.length) {
    const sum = lineTotals.reduce((a, b) => a + b, 0);
    // Line totals may be shown net (= subtotal) or tax-inclusive (= total); either is consistent.
    const target = subtotal ?? total;
    if (target !== null && differs(sum, target) && (total === null || differs(sum, total)))
      add("lineItems", `Line items sum to ${fmt(sum)}, but ${subtotal !== null ? "subtotal" : "total"} is ${fmt(target)}`, "error");
  }
  inv.lineItems.forEach((l, i) => {
    if (l.quantity !== null && l.unitPrice !== null && l.lineTotal !== null) {
      const expected = l.quantity * l.unitPrice - (l.discount ?? 0);
      const withTax = expected + (l.taxAmount ?? 0);
      if (differs(expected, l.lineTotal) && differs(withTax, l.lineTotal))
        add(`lineItems.${i}.lineTotal`, `Line ${i + 1}: qty × price = ${fmt(expected)}, but line total is ${fmt(l.lineTotal)}`, "warning", l.sourcePage);
    }
  });

  const key = (s: string | null) => (s ?? "").trim().toLowerCase();
  if (inv.invoiceNumber && others.some((o) => key(o.invoiceNumber) === key(inv.invoiceNumber) && key(o.supplierName) === key(inv.supplierName)))
    add("invoiceNumber", "Possible duplicate: same supplier and invoice number already uploaded");

  return issues;
}

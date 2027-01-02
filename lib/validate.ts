import { HANDWRITING_MESSAGE } from "./quality-messages.ts";
import type { Invoice, Issue, IssueKind } from "./schema.ts";
import { GST_RATES, GSTIN_SHAPE, gstinProblem, hsnProblem, normalizeTaxId, vatProblem } from "./tax-ids.ts";

const cents = (n: number) => Math.round(n * 100);
// Allow 1 cent of rounding drift.
const differs = (a: number, b: number) => Math.abs(cents(a) - cents(b)) > 1;
const fmt = (n: number) => n.toFixed(2);
const isIsoDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));

const REQUIRED: (keyof Invoice)[] = ["supplierName", "invoiceNumber", "invoiceDate", "currency", "total"];
const MONEY: (keyof Invoice)[] = ["subtotal", "discount", "taxAmount", "total", "amountPaid", "amountDue"];
const THREE_DECIMAL_CURRENCIES = ["BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND"];
// Digit pairs OCR commonly confuses.
const CONFUSABLE = new Set(["38", "83", "08", "80", "17", "71", "56", "65", "68", "86", "49", "94"]);

/** "545.00" vs "540.00" differ in one character: if that pair is a classic misread, say so. */
function misreadHint(printed: number, expected: number) {
  const a = fmt(printed), b = fmt(expected);
  if (a.length !== b.length) return "";
  const diff = [...a].flatMap((ch, i) => (ch === b[i] ? [] : [ch + b[i]]));
  return diff.length === 1 && CONFUSABLE.has(diff[0]) ? ` A "${diff[0][0]}" may have been misread for "${diff[0][1]}".` : "";
}

// Countries whose cash totals are rounded to 5 cents, so the printed total may be 2 cents off.
const FIVE_CENT_CURRENCIES = ["MYR", "SGD", "AUD", "CAD", "CHF"];

/**
 * Is `tax` already inside `amount`? Only when it is a whole-number rate of the amount without it (0.90 in 15.90 = 6%)
 * and not one of the amount itself: 100 + 20 tax with total 100 is more likely a subtotal read as the total.
 */
function taxIncluded(amount: number, tax: number) {
  const wholeRate = (net: number) => !differs((net * Math.round((tax / net) * 100)) / 100, tax);
  return tax > 0 && amount > tax && wholeRate(amount - tax) && !wholeRate(amount);
}

/** Duplicate-check normalisation. Unicode-aware so non-Latin names don't normalise to "". */
export const dupKey = (s: string | null | undefined) => (s ?? "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

const hasThreeDecimals = (n: number) => Math.abs(n * 100 - Math.round(n * 100)) > 1e-6 && Math.abs(n * 1000 - Math.round(n * 1000)) < 1e-6;

/** Another stored invoice, for duplicate checks. */
type Other = { supplierName: string | null; invoiceNumber: string | null; invoiceDate?: string | null; total?: number | null; fileName?: string; id?: string };

/**
 * Flags missing, inconsistent and suspicious values. Never changes the invoice.
 * Flags come from the data itself or from the extractor's own uncertainty list; no confidence scores are invented.
 */
export function validateInvoice(
  inv: Invoice,
  others: Other[] = [],
  today = new Date(),
): Issue[] {
  const issues: Issue[] = [];
  const add = (field: string, kind: IssueKind, message: string, severity: Issue["severity"] = "warning", page?: number | null, relatedId?: string) =>
    issues.push({ field, kind, message, severity, page, ...(relatedId && { relatedId }) });

  for (const f of REQUIRED)
    if (inv[f] === null || inv[f] === "") add(f, "missing", "Not found on document", f === "total" ? "error" : "warning");
  if (inv.uncertainFields.includes("handwriting")) add("handwriting", "quality", HANDWRITING_MESSAGE);
  for (const f of new Set(inv.uncertainFields)) if (f !== "handwriting") add(f, "uncertain", "Marked as uncertain during extraction. Check it against the PDF");

  for (const f of ["invoiceDate", "dueDate"] as const) {
    const v = inv[f];
    if (v && !isIsoDate(v)) add(f, "invalid", `"${v}" is not a valid YYYY-MM-DD date`, "error");
  }
  if (inv.invoiceDate && inv.dueDate && isIsoDate(inv.invoiceDate) && isIsoDate(inv.dueDate) && inv.dueDate < inv.invoiceDate)
    add("dueDate", "invalid", "Due date is before invoice date");
  if (inv.invoiceDate && isIsoDate(inv.invoiceDate) && Date.parse(inv.invoiceDate) > today.getTime() + 86_400_000)
    add("invoiceDate", "invalid", "Invoice date is in the future");
  if (inv.currency && !/^[A-Z]{3}$/.test(inv.currency)) add("currency", "invalid", `"${inv.currency}" is not a 3-letter currency code`);

  // GSTIN / VAT numbers: format and check digits (offline; registration itself isn't checked).
  const gst = inv.currency === "INR" || [inv.supplierTaxId, inv.customerTaxId].some((t) => t && GSTIN_SHAPE.test(normalizeTaxId(t)));
  for (const f of ["supplierTaxId", "customerTaxId"] as const) {
    const n = normalizeTaxId(inv[f] ?? "");
    if (!n) continue;
    const problem = gst && /^\d{2}[A-Z]/.test(n) ? gstinProblem(n) : vatProblem(n);
    if (problem) add(f, "invalid", problem);
  }

  // Letters inside digit runs are a classic OCR confusion (O/0, I/1, l/1).
  for (const f of ["invoiceNumber", "poNumber"] as const) {
    const v = inv[f];
    if (v && /\d[OoIl]|[OoIl]\d/.test(v) && (v.match(/\d/g)?.length ?? 0) >= 3)
      add(f, "ambiguous", `"${v}" mixes letters O/I/l with digits; check for O/0 or I/1 confusion`);
  }
  if (!THREE_DECIMAL_CURRENCIES.includes(inv.currency ?? ""))
    for (const f of MONEY) {
      const v = inv[f] as number | null;
      if (v !== null && hasThreeDecimals(v)) add(f, "ambiguous", `${v} has 3 decimal places; a thousands separator may have been read as a decimal point`);
    }

  const { subtotal, discount, taxAmount, total, amountPaid, amountDue } = inv;
  if (subtotal !== null && total !== null) {
    const net = subtotal - (discount ?? 0), expected = net + (taxAmount ?? 0);
    const matches = (n: number) => !differs(n, total) || (FIVE_CENT_CURRENCIES.includes(inv.currency ?? "") && cents(total) % 5 === 0 && Math.abs(cents(n) - cents(total)) <= 2);
    if (!matches(expected) && !(matches(net) && taxIncluded(net, taxAmount ?? 0)))
      add("total", "mismatch", `Subtotal − discount + tax = ${fmt(expected)}, but total is ${fmt(total)}.${misreadHint(total, expected)}`.replace(/\.$/, ""), "error");
  }
  if (total !== null && amountDue !== null && differs(total - (amountPaid ?? 0), amountDue))
    add("amountDue", "mismatch", `Total − paid = ${fmt(total - (amountPaid ?? 0))}, but amount due is ${fmt(amountDue)}`);

  let linesIncludeTax = false;
  const lineTotals = inv.lineItems.map((l) => l.lineTotal).filter((n): n is number => n !== null);
  if (lineTotals.length && lineTotals.length === inv.lineItems.length) {
    const sum = lineTotals.reduce((a, b) => a + b, 0);
    // Line totals may be shown net (= subtotal) or tax-inclusive (= total); either is consistent.
    const target = subtotal ?? total;
    linesIncludeTax = subtotal !== null && total !== null && differs(sum, subtotal) && !differs(sum, total);
    if (target !== null && differs(sum, target) && (total === null || differs(sum, total)))
      add("lineItems", "mismatch", `Line items sum to ${fmt(sum)}, but ${subtotal !== null ? "subtotal" : "total"} is ${fmt(target)}`, "error");
  }
  const lineTax = inv.lineItems.map((l) => l.taxAmount);
  if (taxAmount !== null && lineTax.length && lineTax.every((t) => t !== null)) {
    const sum = (lineTax as number[]).reduce((a, b) => a + b, 0);
    if (differs(sum, taxAmount)) add("taxAmount", "mismatch", `Line taxes sum to ${fmt(sum)}, but tax is ${fmt(taxAmount)}`);
  }

  inv.lineItems.forEach((l, i) => {
    const line = `Line ${i + 1}`;
    if (!l.description?.trim()) add(`lineItems.${i}.description`, "missing", `${line}: description not found`, "warning", l.sourcePage);
    if (l.lineTotal === null) add(`lineItems.${i}.lineTotal`, "missing", `${line}: amount not found`, "warning", l.sourcePage);
    const hsn = l.hsnCode?.trim() && hsnProblem(l.hsnCode);
    if (hsn) add(`lineItems.${i}.hsnCode`, "invalid", `${line}: "${l.hsnCode}" isn't a valid code. ${hsn}`, "warning", l.sourcePage);
    if (gst && l.taxRate !== null && !GST_RATES.includes(l.taxRate))
      add(`lineItems.${i}.taxRate`, "invalid", `${line}: ${l.taxRate}% is not a GST rate`, "warning", l.sourcePage);
    const base = l.quantity !== null && l.unitPrice !== null ? l.quantity * l.unitPrice - (l.discount ?? 0) : null;
    // Unit price before tax, amount after it: the amounts are already confirmed by adding up to the total.
    const taxOnTop = linesIncludeTax && base !== null && l.lineTotal !== null && l.lineTotal > base && l.lineTotal - base <= (taxAmount ?? 0);
    if (base !== null && l.lineTotal !== null && differs(base, l.lineTotal) && differs(base + (l.taxAmount ?? 0), l.lineTotal) && !taxOnTop)
      add(`lineItems.${i}.lineTotal`, "mismatch", `${line}: qty × price = ${fmt(base)}, but line total is ${fmt(l.lineTotal)}.${misreadHint(l.lineTotal, base)}`.replace(/\.$/, ""), "warning", l.sourcePage);
    if (l.taxRate !== null && l.taxAmount !== null) {
      // The tax base may be qty × price, a net line total, or a tax-inclusive line total minus its tax.
      const bases = [base, l.lineTotal, l.lineTotal !== null ? l.lineTotal - l.taxAmount : null].filter((b): b is number => b !== null);
      if (bases.length && bases.every((b) => differs((b * l.taxRate!) / 100, l.taxAmount!)))
        add(`lineItems.${i}.taxAmount`, "mismatch", `${line}: tax ${fmt(l.taxAmount)} isn't ${l.taxRate}% of the line amount ${fmt(bases[0])}`, "warning", l.sourcePage);
    }
  });

  // Duplicates are only flagged, never removed, and always need the same supplier key (lib/pipeline.ts dupScope relies on it).
  const key = dupKey;
  const sup = key(inv.supplierName), num = key(inv.invoiceNumber);
  const as = (o: Other) => (o.fileName ? ` as "${o.fileName}"` : " as another uploaded invoice");
  const sameNumber = num ? others.find((o) => key(o.invoiceNumber) === num && key(o.supplierName) === sup) : undefined;
  if (sameNumber) {
    if (total !== null && sameNumber.total != null && !differs(total, sameNumber.total))
      add("invoiceNumber", "duplicate", `Duplicate: same supplier, invoice number and total${as(sameNumber)}. Exporting both would count it twice`, "error", null, sameNumber.id);
    else add("invoiceNumber", "duplicate", `Possible duplicate: same supplier and invoice number${as(sameNumber)}, but a different total`, "warning", null, sameNumber.id);
  } else if (sup && inv.invoiceDate && total !== null) {
    const o = others.find((o) => key(o.supplierName) === sup && o.invoiceDate === inv.invoiceDate && o.total != null && !differs(o.total, total));
    if (o) add("invoiceNumber", "duplicate", `Possible duplicate: same supplier, date and total${as(o)}, with a different or missing invoice number`, "warning", null, o.id);
  }

  return issues;
}

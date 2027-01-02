// Run: npm test  (Node's built-in runner, synthetic data only)
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import ExcelJS from "exceljs";
import { buildCsv, buildXlsx } from "./export.ts";
import { inspectPdf, normalizeDate, parseInvoiceText } from "./extract.ts";
import { emptyInvoice, type Doc, type Invoice } from "./schema.ts";
import { validateInvoice } from "./validate.ts";

const inv = (p: Partial<Invoice>): Invoice => ({
  ...emptyInvoice(), supplierName: "Acme", invoiceNumber: "A-1", invoiceDate: "2026-01-05", currency: "USD", ...p,
});
const item = (quantity: number, unitPrice: number, lineTotal: number) => ({
  description: "x", sku: null, quantity, unit: null, unitPrice, discount: null, taxRate: null, taxAmount: null, lineTotal, sourcePage: 1, hsnCode: null,
});

test("consistent invoice has no issues", () => {
  const issues = validateInvoice(inv({ subtotal: 100, taxAmount: 8.25, total: 108.25, lineItems: [item(2, 50, 100)] }));
  assert.deepEqual(issues, []);
});

test("flags total mismatch, missing fields, bad line math, bad dates, duplicates", () => {
  const issues = validateInvoice(
    inv({ currency: null, subtotal: 100, taxAmount: 10, total: 999, dueDate: "2025-12-01", lineItems: [item(3, 10, 100)] }),
    [{ supplierName: "ACME ", invoiceNumber: "a-1" }],
  );
  const fields = issues.map((i) => i.field);
  for (const f of ["currency", "total", "lineItems.0.lineTotal", "dueDate", "invoiceNumber"]) assert.ok(fields.includes(f), f);
});

test("tax-inclusive bills and 5-cent rounding add up; a subtotal read as the total is still flagged", () => {
  const sums = (p: Partial<Invoice>) => validateInvoice(inv(p)).filter((i) => i.kind === "mismatch").map((i) => i.field);
  assert.deepEqual(sums({ subtotal: 15.9, taxAmount: 0.9, total: 15.9 }), []); // 6% inside
  assert.deepEqual(sums({ subtotal: 717.97, taxAmount: 124.61, total: 717.97 }), []); // 21% inside
  assert.deepEqual(sums({ subtotal: 100, taxAmount: 20, total: 100 }), ["total"]); // 20% on top, or 25% inside: ask
  assert.deepEqual(sums({ subtotal: 741, taxAmount: 61.13, total: 741 }), ["total"]); // 8.25% on top
  assert.deepEqual(sums({ subtotal: 15.9, taxAmount: 0.9, total: 16.9 }), ["total"]);
  assert.deepEqual(sums({ currency: "MYR", subtotal: 33.92, total: 33.9 }), []);
  assert.deepEqual(sums({ currency: "MYR", subtotal: 33.95, total: 33.9 }), ["total"]);
  assert.deepEqual(sums({ subtotal: 33.92, total: 33.9 }), ["total"]); // USD has no cash rounding
  // Unit prices before tax, amounts after it.
  const lines = [item(1, 50, 53), item(2, 25, 53)];
  assert.deepEqual(sums({ subtotal: 100, taxAmount: 6, total: 106, lineItems: lines }), []);
  assert.deepEqual(sums({ subtotal: 100, taxAmount: 6, total: 106, lineItems: [item(1, 40, 53), item(2, 25, 53)] }), ["lineItems.0.lineTotal"]);
});

test("duplicates: definite vs possible, never on unrelated invoices", () => {
  const dup = (p: Partial<Invoice>, o: Parameters<typeof validateInvoice>[1]) =>
    validateInvoice(inv({ total: 100, ...p }), o).filter((i) => i.kind === "duplicate");
  // Same supplier + number + total (punctuation/case ignored) → definite, an error, names the file.
  const [d] = dup({}, [{ supplierName: "acme.", invoiceNumber: "A 1", total: 100, fileName: "copy.pdf", id: "other-id" }]);
  assert.equal(d.severity, "error");
  assert.equal(d.relatedId, "other-id"); // the review screen links to the matching document
  assert.match(d.message, /^Duplicate: .*"copy\.pdf"/);
  // Same supplier + number, different total → possible.
  assert.equal(dup({}, [{ supplierName: "Acme", invoiceNumber: "A-1", total: 90 }])[0].severity, "warning");
  // Same supplier + date + total, different number → possible.
  assert.match(dup({}, [{ supplierName: "Acme", invoiceNumber: "B-7", invoiceDate: "2026-01-05", total: 100 }])[0].message, /^Possible duplicate: same supplier, date/);
  // Different supplier, or same supplier on another date → nothing.
  assert.equal(dup({}, [{ supplierName: "Other", invoiceNumber: "A-1", total: 100 }]).length, 0);
  assert.equal(dup({}, [{ supplierName: "Acme", invoiceNumber: "B-7", invoiceDate: "2026-02-05", total: 100 }]).length, 0);
  // Non-Latin supplier names must not all normalise to the same empty key.
  assert.equal(dup({ supplierName: "टाटा", invoiceNumber: "1" }, [{ supplierName: "インフォ", invoiceNumber: "1", total: 100 }]).length, 0);
});

test("zero is not missing; one-cent rounding is tolerated", () => {
  // 1 cent of drift (10.01 vs 10.00) is tolerated. (10.005 would now be flagged as a possible separator misread.)
  const issues = validateInvoice(inv({ subtotal: 10.01, taxAmount: 0, total: 10.0 }));
  assert.deepEqual(issues, []);
});

test("normalizeDate handles common formats and rejects garbage", () => {
  assert.equal(normalizeDate("2026-10-14"), "2026-10-14");
  assert.equal(normalizeDate("14/10/2026"), "2026-10-14");
  assert.equal(normalizeDate("10/14/2026"), "2026-10-14");
  assert.equal(normalizeDate("14 Oct 2026"), "2026-10-14");
  assert.equal(normalizeDate("October 14, 2026"), "2026-10-14");
  assert.equal(normalizeDate("soon"), null);
});

test("heuristic parser reads the sample invoice", async () => {
  if (!fs.existsSync("samples/sample-invoice.pdf")) assert.fail("run npm run sample first");
  const buf = fs.readFileSync("samples/sample-invoice.pdf");
  assert.deepEqual(await inspectPdf(buf), { pages: 1, quality: { kind: "digital", scannedPages: [], warnings: [], acknowledgedAt: null } });
  const { extractText, getDocumentProxy } = await import("unpdf");
  const { text } = await extractText(await getDocumentProxy(new Uint8Array(buf)), { mergePages: true });
  const i = parseInvoiceText(text);
  assert.equal(i.invoiceNumber, "INV-2026-0142");
  assert.equal(i.invoiceDate, "2026-10-14");
  assert.equal(i.dueDate, "2026-11-13");
  assert.equal(i.subtotal, 741);
  assert.equal(i.taxAmount, 61.13);
  assert.equal(i.total, 802.13);
  assert.equal(i.currency, "USD");
  assert.equal(i.lineItems.length, 3);
  assert.equal(validateInvoice(i).filter((x) => x.severity === "error").length, 0);
});

test("inspectPdf rejects non-PDF content", async () => {
  assert.deepEqual(await inspectPdf(Buffer.from("hello")), { error: "Not a PDF file" });
  assert.deepEqual(await inspectPdf(Buffer.from("%PDF-1.4 garbage")), { error: "PDF is corrupt or unreadable" });
});

const doc = (invoice: Invoice): Doc => ({
  id: "00000000-0000-0000-0000-000000000000", userId: "u1", fileName: "a.pdf", size: 1, pages: 1, status: "ready", extractor: "heuristic",
  error: null, invoice, issues: [{ field: "total", message: "check", severity: "warning" }], createdAt: "", updatedAt: "",
});

test("xlsx has three sheets with typed cells", async () => {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await buildXlsx([doc(inv({ total: 1234.5, lineItems: [item(1, 1234.5, 1234.5)] }))]) as never);
  assert.deepEqual(wb.worksheets.map((w) => w.name), ["Invoice Summary", "Line Items", "Extraction Issues"]);
  const s = wb.getWorksheet("Invoice Summary")!;
  assert.ok(s.getCell("C2").value instanceof Date);
  assert.equal(s.getCell("I2").value, 1234.5);
  assert.equal(wb.getWorksheet("Extraction Issues")!.rowCount, 2);
});

test("csv escapes quotes, commas and formula injection", () => {
  const csv = buildCsv([doc(inv({ supplierName: '=HYPERLINK("x")', customerName: "Smith, Jo" }))]);
  assert.ok(csv.includes(`"'=HYPERLINK(""x"")"`));
  assert.ok(csv.includes(`"Smith, Jo"`));
});

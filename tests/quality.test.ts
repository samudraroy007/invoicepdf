// Document-quality screening and extraction checks, on synthetic PDFs and invoices only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { getDocumentProxy } from "unpdf";
import { inspectPdf } from "../lib/extract.ts";
import { assessQuality, measureScan } from "../lib/quality.ts";
import { HANDWRITING_MESSAGE, holdSummary, needsConfirmation, POOR_SCAN_MESSAGE, type Quality } from "../lib/quality-messages.ts";
import { emptyInvoice, type Invoice } from "../lib/schema.ts";
import { validateInvoice } from "../lib/validate.ts";
import { buildPdf, DIGITAL_INVOICE, type PageSpec } from "./synthetic-pdf.ts";

/** Assess as the AI extractors would (they can read scans); `textOnly` mimics heuristic mode. */
async function assess(pages: PageSpec[], textOnly = false) {
  return assessQuality(await getDocumentProxy(new Uint8Array(buildPdf(pages))), textOnly);
}
async function quality(pages: PageSpec[], textOnly = false): Promise<Quality> {
  const r = await assess(pages, textOnly);
  assert.ok("quality" in r, `expected acceptance, got ${"error" in r ? r.error : ""}`);
  return r.quality;
}
const codes = (q: Quality) => q.warnings.map((w) => w.code);

test("1. a normal digital PDF passes with no warnings or notes", async () => {
  const q = await quality([DIGITAL_INVOICE]);
  assert.equal(q.kind, "digital");
  assert.deepEqual(q.warnings, []);
  assert.equal(needsConfirmation(q), false);
});

test("2. a clear scan is accepted for processing; it only gets an informational note", async () => {
  const q = await quality([{ scan: { dpi: 200 } }]);
  assert.equal(q.kind, "scanned");
  assert.deepEqual(codes(q), ["scanned"]);
  assert.equal(needsConfirmation(q), false);
});

test("3. a low-resolution scan is held with the low-quality warning", async () => {
  const q = await quality([{ scan: { dpi: 90 } }]);
  assert.ok(codes(q).includes("low_resolution"));
  assert.equal(holdSummary(q)?.title, POOR_SCAN_MESSAGE);
  assert.match(holdSummary(q)!.reasons[0], /about 90 DPI/);
});

test("3b. faint and blurred scans are held; mild softness is not flagged", async () => {
  assert.ok(codes(await quality([{ scan: { dpi: 200, ink: 175, paper: 235 } }])).includes("low_contrast"));
  assert.ok(codes(await quality([{ scan: { dpi: 200, blur: 3 } }])).includes("blurry"));
  assert.deepEqual(codes(await quality([{ scan: { dpi: 200, blur: 1 } }])), ["scanned"]);
});

test("4. tilted and sideways scans are detected; a 1° tilt is tolerated", async () => {
  const tilted = await quality([{ scan: { dpi: 150, skewDeg: 5 } }]);
  assert.ok(codes(tilted).includes("skewed"));
  assert.match(tilted.warnings.find((w) => w.code === "skewed")!.message, /about 5°/);
  assert.ok(codes(await quality([{ scan: { dpi: 150, sideways: true } }])).includes("sideways"));
  assert.deepEqual(codes(await quality([{ scan: { dpi: 150, skewDeg: 1 } }])), ["scanned"]);
});

test("5. handwriting: ink annotations trigger the warning; plain scans make no handwriting claim either way", async () => {
  const inked = await quality([{ scan: { dpi: 200 }, ink: true }]);
  assert.ok(codes(inked).includes("handwriting"));
  assert.equal(holdSummary(inked)?.title, HANDWRITING_MESSAGE);
  // Without evidence there is no handwriting warning, only the general note that it isn't reliably supported.
  const plain = await quality([{ scan: { dpi: 200 } }]);
  assert.ok(!codes(plain).includes("handwriting"));
  assert.match(plain.warnings[0].message, /Handwritten values are not reliably supported/);
  // An AI extractor that reports handwriting produces a review warning with the same message.
  const issues = validateInvoice({ ...goodInvoice(), uncertainFields: ["handwriting", "total"] });
  assert.ok(issues.some((i) => i.field === "handwriting" && i.message === HANDWRITING_MESSAGE));
});

test("6. corrupted PDFs are rejected", async () => {
  assert.deepEqual(await inspectPdf(Buffer.from("%PDF-1.4 not really a pdf")), { error: "PDF is corrupt or unreadable" });
});

test("7. empty files, blank pages and unreadably low resolution are rejected", async () => {
  assert.deepEqual(await inspectPdf(Buffer.alloc(0)), { error: "File is empty" });
  assert.deepEqual(await assess([{ scan: { dpi: 150, blank: true } }]), { error: "PDF pages are blank or have no readable content" });
  const tiny = await assess([{ scan: { dpi: 40 } }]);
  assert.ok("error" in tiny && /40 DPI, too low to read/.test(tiny.error));
});

test("7b. without AI extraction a fully scanned PDF is rejected; a partly scanned one is held", async () => {
  const scanned = await assess([{ scan: { dpi: 200 } }], true);
  assert.ok("error" in scanned && /needs AI extraction/.test(scanned.error));
  const mixed = await quality([DIGITAL_INVOICE, { scan: { dpi: 200 } }], true);
  assert.equal(mixed.kind, "mixed");
  assert.deepEqual(mixed.warnings.find((w) => w.code === "text_only_mode")?.pages, [2]);
  assert.equal(needsConfirmation(mixed), true);
});

// ---------- extracted-value checks ----------

function goodInvoice(p: Partial<Invoice> = {}): Invoice {
  return {
    ...emptyInvoice(), supplierName: "Acme Test Supplies Ltd", invoiceNumber: "TEST-1001", invoiceDate: "2026-10-14", currency: "USD",
    subtotal: 25.5, taxAmount: 2.55, total: 28.05,
    lineItems: [
      { description: "Widget A", sku: null, quantity: 2, unit: null, unitPrice: 10, discount: null, taxRate: 10, taxAmount: 2, lineTotal: 20, sourcePage: 1, hsnCode: null },
      { description: "Widget B", sku: null, quantity: 1, unit: null, unitPrice: 5.5, discount: null, taxRate: 10, taxAmount: 0.55, lineTotal: 5.5, sourcePage: 1, hsnCode: null },
    ],
    ...p,
  };
}
const NOW = new Date("2026-11-23T00:00:00Z");

test("a consistent invoice produces no flags at all", () => {
  assert.deepEqual(validateInvoice(goodInvoice(), [], NOW), []);
});

test("8. a missing total is an error", () => {
  const issues = validateInvoice(goodInvoice({ total: null }), [], NOW);
  assert.deepEqual(issues.map((i) => [i.field, i.kind, i.severity]), [["total", "missing", "error"]]);
});

test("9. arithmetic mismatches are errors, with a misread-digit hint only when one confusable digit explains it", () => {
  const [total] = validateInvoice(goodInvoice({ total: 23.05 }), [], NOW); // 28.05 → 23.05: "3" vs "8"
  assert.equal(total.kind, "mismatch");
  assert.equal(total.severity, "error");
  assert.match(total.message, /A "3" may have been misread for "8"/);
  const [other] = validateInvoice(goodInvoice({ total: 30 }), [], NOW);
  assert.doesNotMatch(other.message, /misread/);
  const lines = validateInvoice(goodInvoice({ subtotal: 30, total: 32.55 }), [], NOW);
  assert.ok(lines.some((i) => i.field === "lineItems" && i.severity === "error"));
  const tax = validateInvoice(goodInvoice({ taxAmount: 3.55, total: 29.05 }), [], NOW);
  assert.ok(tax.some((i) => i.field === "taxAmount" && /Line taxes sum to 2.55/.test(i.message)));
});

test("10. ambiguous values are flagged only with evidence in the value itself or from the extractor", () => {
  const oh = validateInvoice(goodInvoice({ invoiceNumber: "INV-2O26-0142" }), [], NOW);
  assert.deepEqual(oh.map((i) => i.kind), ["ambiguous"]);
  assert.deepEqual(validateInvoice(goodInvoice({ invoiceNumber: "INV-2026-0142" }), [], NOW), []);
  const sep = validateInvoice(goodInvoice({ subtotal: 1.234, total: 3.784, lineItems: [] }), [], NOW);
  assert.ok(sep.some((i) => i.field === "subtotal" && /thousands separator/.test(i.message)));
  assert.deepEqual(validateInvoice(goodInvoice({ currency: "KWD", subtotal: 25.5, taxAmount: 2.555, total: 28.055, lineItems: [] }), [], NOW), []);
  const uncertain = validateInvoice(goodInvoice({ uncertainFields: ["invoiceDate"] }), [], NOW);
  assert.deepEqual(uncertain.map((i) => [i.field, i.kind]), [["invoiceDate", "uncertain"]]);
  assert.ok(!uncertain[0].message.match(/\d+%|confidence score/i), "no invented confidence numbers");
});

test("dates: future invoice dates and due-before-invoice are flagged", () => {
  assert.ok(validateInvoice(goodInvoice({ invoiceDate: "2027-01-05" }), [], NOW).some((i) => /in the future/.test(i.message)));
  assert.ok(validateInvoice(goodInvoice({ dueDate: "2026-10-01" }), [], NOW).some((i) => /before invoice date/.test(i.message)));
});

test("4b. a slightly tilted photo with the dark table showing around the page is not called sideways", () => {
  const w = 900, h = 1200, r = (6 * Math.PI) / 180;
  const gray = new Uint8Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      // Position on the page, which is turned 6° inside the picture.
      const u = (x - 450) * Math.cos(r) + (y - 600) * Math.sin(r), v = (y - 600) * Math.cos(r) - (x - 450) * Math.sin(r);
      const paper = Math.abs(u) < 340 && Math.abs(v) < 470;
      const ink = paper && u > -280 && u < 200 && v > -400 && v < 0 && (v + 400) % 30 < 8 && (u + 280) % 14 < 9;
      gray[y * w + x] = ink ? 25 : paper ? 245 : 90;
    }
  assert.equal(measureScan(gray, w, h, 150).sideways, false);
});

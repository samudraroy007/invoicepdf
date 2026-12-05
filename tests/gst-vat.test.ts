import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyInvoice, type LineItem } from "../lib/schema.ts";
import { gstinProblem, hsnProblem, vatProblem } from "../lib/tax-ids.ts";
import { validateInvoice } from "../lib/validate.ts";

test("GSTIN: real numbers pass; a misread character, a bad state code or a wrong length is named", () => {
  assert.equal(gstinProblem("27AAPFU0939F1ZV"), null);
  assert.equal(gstinProblem("29 aagcb 7383j 1z4"), null, "spaces and lower case are normalised");
  assert.match(gstinProblem("27AAPFU0939F1ZX")!, /check character/);
  assert.match(gstinProblem("45AAPFU0939F1ZV")!, /state code/);
  assert.match(gstinProblem("27AAPFU0939F1Z")!, /15 characters/);
});

test("VAT: UK check digits and EU formats; other countries are not judged", () => {
  assert.equal(vatProblem("GB 980 7806 84"), null);
  assert.match(vatProblem("GB123456789")!, /check digits/);
  assert.equal(vatProblem("NL123456789B01"), null);
  assert.match(vatProblem("DE12345678")!, /format/);
  assert.equal(vatProblem("US-12-3456789"), undefined);
});

test("HSN/SAC: 4, 6 or 8 digits", () => {
  for (const ok of ["8471", "998314", "84713010"]) assert.equal(hsnProblem(ok), null, ok);
  for (const bad of ["847", "84713", "84A1"]) assert.ok(hsnProblem(bad), bad);
});

test("invoice checks: GSTIN, HSN and non-GST rates flagged only on GST invoices", () => {
  const line = (o: Partial<LineItem>): LineItem => ({ description: "x", sku: null, quantity: 1, unit: null, unitPrice: 100, discount: null, taxRate: 18, taxAmount: 18, lineTotal: 100, sourcePage: 1, hsnCode: "8471", ...o });
  const inv = { ...emptyInvoice(), supplierName: "S", invoiceNumber: "1", invoiceDate: "2026-01-01", currency: "INR", subtotal: 200, taxAmount: 35, total: 235,
    supplierTaxId: "27AAPFU0939F1ZX", lineItems: [line({}), line({ taxRate: 17, taxAmount: 17, hsnCode: "84A" })] };
  const fields = validateInvoice(inv).filter((i) => i.kind === "invalid").map((i) => i.field);
  assert.deepEqual(fields.sort(), ["lineItems.1.hsnCode", "lineItems.1.taxRate", "supplierTaxId"]);
  const usd = { ...inv, currency: "USD", supplierTaxId: null };
  assert.deepEqual(validateInvoice(usd).filter((i) => i.field.endsWith("taxRate")), [], "17% is fine outside GST");
});

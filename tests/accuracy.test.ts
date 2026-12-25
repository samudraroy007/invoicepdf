// The accuracy checker (scripts/accuracy.mjs): marking rules, answer-file checks and a run on the sample. Never an AI call.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { extractInvoice } from "../lib/extract.ts";
import { emptyInvoice, type LineItem } from "../lib/schema.ts";
import { checkAnswer, loadBills, report, run, score } from "../scripts/accuracy.mjs";

const SAMPLE = "samples/sample-invoice.pdf";
const line = (description: string, lineTotal: number): LineItem => ({ description, sku: null, quantity: null, unit: null, unitPrice: null, discount: null, taxRate: null, taxAmount: null, lineTotal, sourcePage: null, hsnCode: null });

test("marking: format differences pass, wrong and invented values fail, unwritten fields are not scored", () => {
  const got = { ...emptyInvoice(), supplierName: "SHARMA  Traders.", invoiceNumber: "ST-2026/118", invoiceDate: "2026-12-25", total: 1180.001, taxAmount: 18, supplierTaxId: "27 abcde1234f1z5" };
  assert.deepEqual(score({ supplierName: "Sharma Traders", invoiceNumber: "ST/2026/118", invoiceDate: "2026-12-24", total: 1180, taxAmount: null }, got), {
    supplierName: { right: 1, of: 1 }, invoiceNumber: { right: 1, of: 1 }, invoiceDate: { right: 0, of: 1 }, total: { right: 1, of: 1 }, taxAmount: { right: 0, of: 1 },
  });
  assert.equal(score({ supplierTaxId: "27ABCDE1234F1Z5" }, got).supplierTaxId.right, 1);
  assert.equal(score({ total: 0 }, emptyInvoice()).total.right, 0, "zero is not the same as missing");
  assert.equal(score({ supplierName: "शर्मा" }, { ...emptyInvoice(), supplierName: "वर्मा" }).supplierName.right, 0, "other scripts are compared, not stripped");
});

test("marking: each line item is matched once, and extra lines count against the score", () => {
  const got = { ...emptyInvoice(), lineItems: [line("Rod", 10), line("Nut", 6), line("Total", 16)] };
  const want = { lineItems: [{ description: "rod", lineTotal: 10 }, { description: "rod", lineTotal: 10 }] };
  assert.deepEqual(score(want, got).lineItems, { right: 1, of: 3 });
});

test("answer files: typing mistakes are reported instead of scored as bad reading", () => {
  assert.throws(() => checkAnswer({ totl: 5 }), /unknown field "totl"/);
  assert.throws(() => checkAnswer({ total: "1,180" }), /plain number/);
  assert.throws(() => checkAnswer({ invoiceDate: "25/12/2026" }), /2026-12-25/);
  assert.throws(() => checkAnswer({ lineItems: [{ amount: 5 }] }), /unknown field "amount" in lineItems/);
  assert.throws(() => checkAnswer({ lineItems: [{ lineTotal: "5" }] }), /plain number/);
});

test("a run uses the app's extraction, reports each bill and field, and scores an unreadable bill zero", async () => {
  const buf = fs.readFileSync(SAMPLE);
  const { invoice } = await extractInvoice(buf);
  const want = { invoiceNumber: invoice.invoiceNumber, total: 1 };
  const text = report(await run([{ name: "a.pdf", buf, want }, { name: "b.pdf", buf: Buffer.from("x"), want }], extractInvoice));
  assert.match(text, /a\.pdf +ok +WRONG +50%/);
  assert.match(text, /b\.pdf +WRONG +WRONG +0%/);
  assert.match(text, /ALL BILLS +- +50% +- +0% .*25%/);
  assert.match(text, new RegExp(`total: expected 1, got ${invoice.total}`));
  assert.match(text, /b\.pdf: could not be read/);
});

test("command: by default it only estimates; --ai refuses free providers; a bill without an answer is listed", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "accuracy-test-"));
  try {
    for (const f of ["bill1.pdf", "bill2.pdf"]) fs.copyFileSync(SAMPLE, path.join(dir, f));
    fs.writeFileSync(path.join(dir, "bill1.json"), JSON.stringify({ total: 1 }));
    assert.deepEqual(loadBills(dir).problems, ["bill2.pdf: no answer file (bill2.json)"]);
    // Free-tier keys, as in development: real bills must never reach them.
    const env = { ...process.env, EXTRACTOR: "", GEMINI_API_KEY: "test-free", GEMINI_PAID_TIER: "", OPENROUTER_API_KEY: "test-free", OPENROUTER_MODEL: "x:free" };
    const cmd = (...args: string[]) => spawnSync(process.execPath, ["scripts/accuracy.mjs", `--dir=${dir}`, ...args], { env, encoding: "utf8" });
    const estimate = cmd();
    assert.match(estimate.stdout, /Bills: 1, pages: 1\. Estimated AI cost: about \$0\.0\d\d/);
    assert.match(estimate.stdout, /Nothing was sent to AI/);
    const ai = cmd("--ai");
    assert.equal(ai.status, 1);
    assert.match(ai.stderr, /No paid, private AI provider/);
    assert.match(cmd("--free").stdout, /ALL BILLS/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

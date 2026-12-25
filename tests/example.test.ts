// The home page example must cost nothing: it never reaches extraction code, takes no file and makes no request.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import ExcelJS from "exceljs";
import * as pdf from "../app/example/pdf/route.ts";
import * as xlsx from "../app/example/excel/route.ts";
import { EXAMPLE } from "../lib/example.ts";
import { extractInvoice } from "../lib/extract.ts";
import { validateInvoice } from "../lib/validate.ts";

const ENTRIES = ["components/marketing/Example.tsx", "app/example/excel/route.ts", "app/example/pdf/route.ts"];

/** Every project file reachable from `entry` through imports, including dynamic ones. */
function reachable(entry: string, seen = new Set<string>()) {
  if (seen.has(entry)) return seen;
  seen.add(entry);
  for (const [, spec] of fs.readFileSync(entry, "utf8").matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)) {
    if (!/^(@\/|\.)/.test(spec)) continue;
    const base = spec.startsWith("@/") ? spec.slice(2) : path.posix.join(path.posix.dirname(entry), spec);
    const file = ["", ".ts", ".tsx", "/index.ts"].map((x) => base + x).find((f) => fs.existsSync(f) && fs.statSync(f).isFile());
    assert.ok(file, `${entry} imports ${spec}, which was not found`);
    reachable(file, seen);
  }
  return seen;
}

test("nothing the example uses can reach the extractor, an AI provider, uploads or the database", () => {
  assert.ok(reachable("lib/pipeline.ts").has("lib/extract.ts"), "the import walk works");
  for (const entry of ENTRIES) {
    const files = [...reachable(entry)];
    assert.deepEqual(files.filter((f) => /lib\/(extract|pipeline|worker|jobs|queue|dispatch|ingest|upload|store-upload|direct-upload|files|statement|inbound)|lib\/(repo|supabase)\//.test(f) && f !== "lib/statement.ts"), [], entry);
    for (const f of files) assert.doesNotMatch(fs.readFileSync(f, "utf8"), /\bextractInvoice\b|\bextractStatement\b|\bfetch\(/, f);
  }
});

test("the example has no upload box, and its routes only answer GET and ignore the request", () => {
  assert.doesNotMatch(fs.readFileSync(ENTRIES[0], "utf8"), /<(input|form)\b|Dropzone|use client/);
  for (const route of [xlsx, pdf]) {
    assert.deepEqual(Object.keys(route).sort(), ["GET", "dynamic"]);
    assert.equal(route.dynamic, "force-static");
    assert.equal(route.GET.length, 0);
  }
});

test("the Excel download holds the saved values; the PDF is the sample", async () => {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await (await xlsx.GET()).arrayBuffer());
  const summary = wb.getWorksheet("Invoice Summary")!.getRow(2).values as unknown[];
  assert.ok(summary.includes(EXAMPLE.invoice.invoiceNumber) && summary.includes(EXAMPLE.invoice.total));
  assert.equal(wb.getWorksheet("Line Items")!.rowCount, 1 + EXAMPLE.invoice.lineItems.length);
  assert.deepEqual(Buffer.from(await pdf.GET().arrayBuffer()), fs.readFileSync("samples/sample-invoice.pdf"));
});

test("the saved result is what the app really reads from the sample (its free reader, no AI)", async () => {
  const { invoice, extractor } = await extractInvoice(fs.readFileSync("samples/sample-invoice.pdf"));
  assert.equal(extractor, "heuristic");
  assert.deepEqual(EXAMPLE.invoice, invoice);
  assert.deepEqual(EXAMPLE.issues.map((i) => [i.field, i.kind, i.message]), validateInvoice(invoice).map((i) => [i.field, i.kind, i.message]));
});

// Upload → hold/continue → correct → review → export, through the real route handlers (synthetic files only).
import assert from "node:assert/strict";
import fs from "node:fs";
import { beforeEach, test } from "node:test";
import * as docs from "../app/api/documents/route.ts";
import * as doc from "../app/api/documents/[id]/route.ts";
import * as exp from "../app/api/export/route.ts";
import { pdfPath } from "../lib/db.ts";
import { mutateStore, readStore } from "./store.ts";
import { processDocument } from "../lib/pipeline.ts";
import { VERIFY_REMINDER } from "../lib/quality-messages.ts";
import { exportCheck } from "../lib/review.ts";
import type { Doc } from "../lib/schema.ts";
import { runAfter } from "./next-server-stub.mjs";
import { buildPdf, DIGITAL_INVOICE } from "./synthetic-pdf.ts";

const SAMPLE = fs.readFileSync("samples/sample-invoice.pdf"); // synthetic sample invoice
const URL_ = "http://test.local";
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const patch = (id: string, body: unknown) =>
  doc.PATCH(new Request(URL_, { method: "PATCH", body: JSON.stringify(body), headers: { "content-type": "application/json" } }), ctx(id));
const get = (id: string) => readStore().documents.find((d) => d.id === id)!;

async function upload(...files: [string, Buffer][]) {
  const fd = new FormData();
  for (const [name, buf] of files) fd.append("files", new File([new Uint8Array(buf)], name, { type: "application/pdf" }));
  const res = await docs.POST(new Request(`${URL_}/api/documents`, { method: "POST", body: fd }));
  return (await res.json()).results as { fileName: string; id?: string; error?: string; hold?: { title: string; reasons: string[] }; notes?: string[] }[];
}

beforeEach(() => {
  for (const d of readStore().documents) fs.rmSync(pdfPath(d.id), { force: true });
  mutateStore((db) => Object.assign(db, { documents: [], exports: [] }));
});

test("13. a mixed batch: each file is judged on its own and a held file doesn't hold up the others", async () => {
  const lowRes = buildPdf([DIGITAL_INVOICE, { scan: { dpi: 90 } }]); // partly scanned at low resolution
  const blank = buildPdf([{ scan: { dpi: 150, blank: true } }]);
  const results = await upload(["good.pdf", SAMPLE], ["low-res.pdf", lowRes], ["blank.pdf", blank], ["broken.pdf", Buffer.from("%PDF-1.4 junk")]);

  assert.ok(results[0].id && !results[0].hold);
  assert.ok(results[1].id && results[1].hold, "low-res file is stored but held");
  assert.ok(results[1].hold!.reasons.some((r) => /about 90 DPI/.test(r)));
  assert.equal(results[2].error, "PDF pages are blank or have no readable content");
  assert.equal(results[3].error, "PDF is corrupt or unreadable");

  await runAfter();
  assert.equal(get(results[0].id!).status, "needs_review");
  const held = get(results[1].id!);
  assert.equal(held.status, "on_hold");
  assert.equal(held.invoice, null, "held files are not extracted");

  // Even a direct pipeline call leaves a held file alone; bulk reprocess can't skip the decision either.
  await processDocument(held.userId, held.id);
  assert.equal(get(held.id).status, "on_hold");
  assert.equal((await patch(held.id, { action: "reprocess" })).status, 409);

  // "Continue anyway" records the decision, extracts, and keeps the warning visible for review.
  assert.equal((await patch(held.id, { action: "continue" })).status, 200);
  await runAfter();
  const done = get(held.id);
  assert.ok(done.quality?.acknowledgedAt);
  assert.equal(done.status, "needs_review");
  assert.ok(done.issues.some((i) => i.kind === "quality" && /Low resolution/.test(i.message)));
});

async function extracted(): Promise<Doc> {
  const [r] = await upload(["sample.pdf", SAMPLE]);
  await runAfter();
  return get(r.id!);
}

test("11. a correction is recorded, survives review, and is what gets exported", async () => {
  const d = await extracted();
  const corrected = { ...d.invoice!, invoiceNumber: "INV-2026-0142-A", uncertainFields: [] };
  assert.equal((await patch(d.id, { invoice: corrected })).status, 200);
  assert.equal((await patch(d.id, { action: "review" })).status, 200);

  const after = get(d.id);
  assert.deepEqual(after.review!.corrections.map((c) => [c.field, c.from, c.to]), [["invoiceNumber", "INV-2026-0142", "INV-2026-0142-A"]]);
  assert.ok(after.review!.reviewedAt);
  assert.equal(after.invoice!.invoiceNumber, "INV-2026-0142-A");

  const csv = await (await exp.GET(new Request(`${URL_}/api/export?format=csv&ids=${d.id}`))).text();
  const [header, row] = csv.replace(/^﻿/, "").split("\r\n");
  assert.match(header, /,Status,Reviewed,Open Issues$/);
  assert.match(row, /INV-2026-0142-A/);
  assert.match(row, new RegExp(`,Ready,${after.review!.reviewedAt!.slice(0, 10)},0$`));
});

test("12. reprocessing never silently overwrites saved corrections", async () => {
  const d = await extracted();
  await patch(d.id, { invoice: { ...d.invoice!, total: 900 } });

  const refused = await patch(d.id, { action: "reprocess" });
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).code, "has_corrections");
  assert.equal(get(d.id).invoice!.total, 900, "correction untouched");

  assert.equal((await patch(d.id, { action: "reprocess", discardCorrections: true })).status, 200);
  await runAfter();
  const after = get(d.id);
  assert.equal(after.invoice!.total, 802.13, "explicitly confirmed reprocess replaces it");
  assert.deepEqual(after.review, { reviewedAt: null, corrections: [] });
});

test("14. export surfaces unresolved errors and unreviewed invoices, and marks them in the file", async () => {
  const d = await extracted();
  await patch(d.id, { invoice: { ...d.invoice!, total: 1 } }); // total no longer reconciles
  const check = exportCheck(readStore().documents);
  assert.deepEqual(check, { count: 1, critical: 1, unreviewed: 1 });

  const csv = await (await exp.GET(new Request(`${URL_}/api/export?format=csv`))).text();
  assert.match(csv.split("\r\n")[1], /,Needs review,Not reviewed,\d+$/);

  // Marking it reviewed accepts the flags for export purposes (the file still counts them)…
  await patch(d.id, { action: "review" });
  assert.deepEqual(exportCheck(readStore().documents), { count: 1, critical: 0, unreviewed: 0 });
  // …but any later change needs a fresh review.
  await patch(d.id, { invoice: { ...get(d.id).invoice!, total: 2 } });
  assert.equal(get(d.id).review!.reviewedAt, null);
  assert.deepEqual(exportCheck(readStore().documents), { count: 1, critical: 1, unreviewed: 1 });
  assert.equal(VERIFY_REMINDER, "Please verify extracted values against the original invoice before using them for accounting, tax or financial reporting.");
});

test("a PDF from which no invoice values can be read fails instead of exporting an empty record", async () => {
  const notAnInvoice = buildPdf([{ text: ["Meeting notes", "Discuss the quarterly plan with the team", "Synthetic test document"] }]);
  const [r] = await upload(["notes.pdf", notAnInvoice]);
  await runAfter();
  const d = get(r.id!);
  assert.equal(d.status, "failed");
  assert.equal(d.invoice, null);
  assert.match(d.error!, /No invoice values could be read/);
  assert.equal((await exp.GET(new Request(`${URL_}/api/export?format=csv&ids=${d.id}`))).status, 400);
});

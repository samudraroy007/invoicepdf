// API route handlers called directly, against a throwaway DATA_DIR (see tests/setup.mjs).
import assert from "node:assert/strict";
import fs from "node:fs";
import { beforeEach, test } from "node:test";
import * as docs from "../app/api/documents/route.ts";
import * as doc from "../app/api/documents/[id]/route.ts";
import * as file from "../app/api/documents/[id]/file/route.ts";
import * as exp from "../app/api/export/route.ts";
import { mutate, pdfPath, read } from "../lib/db.ts";
import type { Doc } from "../lib/schema.ts";
import { runAfter } from "./next-server-stub.mjs";

const SAMPLE = fs.readFileSync("samples/sample-invoice.pdf");
const URL_ = "http://test.local";
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const json = (method: string, body: unknown) =>
  new Request(URL_, { method, body: JSON.stringify(body), headers: { "content-type": "application/json" } });

async function upload(...files: [string, Buffer][]) {
  const fd = new FormData();
  for (const [name, buf] of files) fd.append("files", new File([new Uint8Array(buf)], name, { type: "application/pdf" }));
  return docs.POST(new Request(`${URL_}/api/documents`, { method: "POST", body: fd }));
}

/** Upload the sample and run its background job. */
async function uploaded(): Promise<Doc> {
  const res = await upload(["sample-invoice.pdf", SAMPLE]);
  const { results } = await res.json();
  await runAfter();
  return read().documents.find((d) => d.id === results[0].id)!;
}

beforeEach(() => {
  for (const d of read().documents) fs.rmSync(pdfPath(d.id), { force: true });
  mutate((db) => Object.assign(db, { documents: [], exports: [] }));
});

test("POST rejects empty uploads and non-PDF files without storing anything", async () => {
  const empty = await docs.POST(new Request(URL_, { method: "POST", body: new FormData() }));
  assert.equal(empty.status, 400);

  const res = await upload(["notes.pdf", Buffer.from("not a pdf")]);
  assert.equal(res.status, 400);
  assert.deepEqual((await res.json()).results, [{ fileName: "notes.pdf", error: "Not a PDF file" }]);
  assert.equal(read().documents.length, 0);
});

test("POST stores a valid PDF, sanitizes the name, and processes it in the background", async () => {
  const res = await upload(["../../evil<script>.pdf", SAMPLE], ["bad.pdf", Buffer.from("x")]);
  assert.equal(res.status, 201);
  const { results } = await res.json();
  assert.equal(results.length, 2);
  assert.equal(results[1].error, "Not a PDF file");

  const stored = read().documents[0];
  assert.equal(stored.status, "queued");
  assert.ok(!/[/\\<>]/.test(stored.fileName), stored.fileName);
  assert.ok(fs.existsSync(pdfPath(stored.id)));

  await runAfter();
  const done = read().documents[0];
  assert.equal(done.status, "needs_review"); // heuristic mode always flags names for review
  assert.equal(done.extractor, "heuristic");
  assert.equal(done.invoice?.invoiceNumber, "INV-2026-0142");
});

test("second upload of the same invoice is flagged as a possible duplicate", async () => {
  await uploaded();
  const second = await uploaded();
  assert.ok(second.issues.some((i) => i.field === "invoiceNumber" && /duplicate/i.test(i.message)));
  // The earlier copy is flagged too, pointing back at the new one; nothing is deleted.
  const first = read().documents.find((d) => d.id !== second.id)!;
  assert.equal(first.issues.find((i) => i.kind === "duplicate")?.relatedId, second.id);
  assert.equal(read().documents.length, 2);
});

test("GET lists documents and GET by id returns 404 for bad or unknown ids", async () => {
  const d = await uploaded();
  assert.deepEqual((await (await docs.GET()).json()).map((x: Doc) => x.id), [d.id]);
  assert.equal((await (await doc.GET(new Request(URL_), ctx(d.id))).json()).id, d.id);
  assert.equal((await doc.GET(new Request(URL_), ctx("../../etc/passwd"))).status, 404);
  assert.equal((await doc.GET(new Request(URL_), ctx("00000000-0000-0000-0000-000000000000"))).status, 404);
});

test("PATCH validates corrections, re-runs checks, and accepts review", async () => {
  const d = await uploaded();
  const bad = await doc.PATCH(json("PATCH", { invoice: { total: "lots" } }), ctx(d.id));
  assert.equal(bad.status, 400);

  const fixed = { ...d.invoice!, total: 1, uncertainFields: [] };
  const saved = await (await doc.PATCH(json("PATCH", { invoice: fixed }), ctx(d.id))).json();
  assert.equal(saved.invoice.total, 1);
  assert.ok(saved.issues.some((i: { field: string }) => i.field === "total"), "total mismatch is flagged");
  assert.equal(saved.status, "needs_review");

  const reviewed = await (await doc.PATCH(json("PATCH", { action: "review" }), ctx(d.id))).json();
  assert.equal(reviewed.status, "ready");
});

test("PATCH reprocess queues a job and refuses while already processing", async () => {
  const d = await uploaded();
  const ok = await doc.PATCH(json("PATCH", { action: "reprocess" }), ctx(d.id));
  assert.equal(ok.status, 200);
  assert.equal(read().documents[0].status, "queued");
  await runAfter();
  assert.equal(read().documents[0].status, "needs_review");

  mutate((db) => void (db.documents[0].status = "processing"));
  assert.equal((await doc.PATCH(json("PATCH", { action: "reprocess" }), ctx(d.id))).status, 409);
});

test("file route streams the stored PDF privately, 404 otherwise", async () => {
  const d = await uploaded();
  const res = await file.GET(new Request(URL_), ctx(d.id));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/pdf");
  assert.equal(res.headers.get("cache-control"), "private, no-store");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.ok(Buffer.from(await res.arrayBuffer()).equals(SAMPLE));
  assert.equal((await file.GET(new Request(URL_), ctx("nope"))).status, 404);
});

test("export returns 400 with nothing extracted, otherwise CSV/XLSX and records the export", async () => {
  assert.equal((await exp.GET(new Request(`${URL_}/api/export`))).status, 400);

  const d = await uploaded();
  const csv = await exp.GET(new Request(`${URL_}/api/export?format=csv&ids=${d.id}`));
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get("content-type")!, /text\/csv/);
  assert.match(await csv.text(), /INV-2026-0142/);

  const xlsx = await exp.GET(new Request(`${URL_}/api/export`));
  assert.match(xlsx.headers.get("content-type")!, /spreadsheetml/);
  assert.equal(Buffer.from(await xlsx.arrayBuffer()).subarray(0, 2).toString(), "PK"); // zip container
  assert.deepEqual(read().exports.map((e) => e.format), ["xlsx", "csv"]);
});

test("DELETE removes only valid listed ids and their files", async () => {
  const a = await uploaded();
  const b = await uploaded();
  const res = await docs.DELETE(json("DELETE", { ids: [a.id, "../x", 42] }));
  assert.deepEqual(await res.json(), { removed: 1 });
  assert.deepEqual(read().documents.map((d) => d.id), [b.id]);
  assert.ok(!fs.existsSync(pdfPath(a.id)));
  assert.ok(fs.existsSync(pdfPath(b.id)));
});

test("deleting the original clears the duplicate warning on the copy", async () => {
  const a = await uploaded();
  const b = await uploaded();
  assert.ok(read().documents.find((d) => d.id === b.id)!.issues.some((i) => /duplicate/i.test(i.message)));
  await docs.DELETE(json("DELETE", { ids: [a.id] }));
  assert.ok(!read().documents[0].issues.some((i) => /duplicate/i.test(i.message)));
});

test("PATCH refuses edits and review while the document is being processed", async () => {
  const d = await uploaded();
  mutate((db) => void (db.documents[0].status = "queued"));
  assert.equal((await doc.PATCH(json("PATCH", { invoice: d.invoice }), ctx(d.id))).status, 409);
  assert.equal((await doc.PATCH(json("PATCH", { action: "review" }), ctx(d.id))).status, 409);
  assert.equal(read().documents[0].status, "queued");
});

/** Minimal valid PDF with zero pages (synthetic). */
function zeroPagePdf() {
  const objs = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [] /Count 0 >>"];
  let p = "%PDF-1.4\n";
  const off = objs.map((b, i) => { const at = Buffer.byteLength(p); p += `${i + 1} 0 obj\n${b}\nendobj\n`; return at; });
  const x = Buffer.byteLength(p);
  p += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${off.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF\n`;
  return Buffer.from(p);
}

test("a mixed batch keeps the good files and explains each rejected one, in order", async () => {
  const res = await upload(
    ["good.pdf", SAMPLE], ["empty.pdf", Buffer.alloc(0)], ["no-pages.pdf", zeroPagePdf()],
    ["broken.pdf", Buffer.from("%PDF-1.4 not really")], ["notes.pdf", Buffer.from("hello")],
  );
  assert.equal(res.status, 201);
  const { results } = await res.json();
  assert.ok(results[0].id);
  assert.deepEqual(results.slice(1).map((r: { error: string }) => r.error), ["File is empty", "PDF has no pages", "PDF is corrupt or unreadable", "Not a PDF file"]);
  assert.deepEqual(read().documents.map((d) => d.fileName), ["good.pdf"]);
});

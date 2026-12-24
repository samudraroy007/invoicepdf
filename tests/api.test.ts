// API route handlers called directly, against a throwaway DATA_DIR (see tests/setup.mjs).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { beforeEach, test } from "node:test";
import * as docs from "../app/api/documents/route.ts";
import * as doc from "../app/api/documents/[id]/route.ts";
import * as file from "../app/api/documents/[id]/file/route.ts";
import * as exp from "../app/api/export/route.ts";
import { pdfPath } from "../lib/db.ts";
import { isDefinitive, RepoError, toRepoError } from "../lib/repo/errors.ts";
import { repo } from "../lib/repo/index.ts";
import { mutateStore, readStore } from "./store.ts";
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
  return readStore().documents.find((d) => d.id === results[0].id)!;
}

beforeEach(() => {
  fs.rmSync(path.dirname(pdfPath(randomUUID())), { recursive: true, force: true }); // throwaway DATA_DIR, orphans included
  mutateStore((db) => Object.assign(db, { documents: [], exports: [] }));
});

test("POST rejects empty uploads and non-PDF files without storing anything", async () => {
  const empty = await docs.POST(new Request(URL_, { method: "POST", body: new FormData() }));
  assert.equal(empty.status, 400);

  const res = await upload(["notes.pdf", Buffer.from("not a pdf")]);
  assert.equal(res.status, 400);
  assert.deepEqual((await res.json()).results, [{ fileName: "notes.pdf", error: "Not a PDF file" }]);
  assert.equal(readStore().documents.length, 0);
});

test("POST stores a valid PDF, sanitizes the name, and processes it in the background", async () => {
  const res = await upload(["../../evil<script>.pdf", SAMPLE], ["bad.pdf", Buffer.from("x")]);
  assert.equal(res.status, 201);
  const { results } = await res.json();
  assert.equal(results.length, 2);
  assert.equal(results[1].error, "Not a PDF file");

  const stored = readStore().documents[0];
  assert.equal(stored.status, "queued");
  assert.ok(!/[/\\<>]/.test(stored.fileName), stored.fileName);
  assert.ok(fs.existsSync(pdfPath(stored.id)));

  await runAfter();
  const done = readStore().documents[0];
  assert.equal(done.status, "needs_review"); // heuristic mode always flags names for review
  assert.equal(done.extractor, "heuristic");
  assert.equal(done.invoice?.invoiceNumber, "INV-2026-0142");
});

test("second upload of the same invoice is flagged as a possible duplicate", async () => {
  await uploaded();
  const second = await uploaded();
  assert.ok(second.issues.some((i) => i.field === "invoiceNumber" && /duplicate/i.test(i.message)));
  // The earlier copy is flagged too, pointing back at the new one; nothing is deleted.
  const first = readStore().documents.find((d) => d.id !== second.id)!;
  assert.equal(first.issues.find((i) => i.kind === "duplicate")?.relatedId, second.id);
  assert.equal(readStore().documents.length, 2);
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

test("PATCH stores an invalid page number as unknown instead of rejecting the edit", async () => {
  const d = await uploaded();
  const lines = [0, -1, 2.5, 2].map((sourcePage) => ({ ...d.invoice!.lineItems[0], sourcePage }));
  const saved = await (await doc.PATCH(json("PATCH", { invoice: { ...d.invoice!, lineItems: lines } }), ctx(d.id))).json();
  assert.deepEqual(saved.invoice.lineItems.map((l: { sourcePage: number | null }) => l.sourcePage), [null, null, null, 2]);
  assert.deepEqual(readStore().documents.find((x) => x.id === d.id)!.invoice!.lineItems.map((l) => l.sourcePage), [null, null, null, 2]);
});

test("PATCH reprocess queues a job and refuses while already processing", async () => {
  const d = await uploaded();
  const ok = await doc.PATCH(json("PATCH", { action: "reprocess" }), ctx(d.id));
  assert.equal(ok.status, 200);
  assert.equal(readStore().documents[0].status, "queued");
  await runAfter();
  assert.equal(readStore().documents[0].status, "needs_review");

  mutateStore((db) => void (db.documents[0].status = "processing"));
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
  assert.deepEqual(readStore().exports.map((e) => e.format), ["xlsx", "csv"]);
});

test("export rows keep upload order, oldest first, including uploads in the same millisecond", async () => {
  await uploaded();
  await uploaded();
  const csv = async () => (await exp.GET(new Request(`${URL_}/api/export?format=csv`))).text();
  mutateStore((db) => {
    db.documents.forEach((d, i) => (d.invoice!.invoiceNumber = `ORDER-${i}`));
    db.documents[1].createdAt = new Date(Date.parse(db.documents[0].createdAt) + 1000).toISOString();
  });
  let text = await csv();
  assert.ok(text.indexOf("ORDER-0") < text.indexOf("ORDER-1"));
  mutateStore((db) => void (db.documents[1].createdAt = db.documents[0].createdAt)); // same-ms tie: stored order decides
  text = await csv();
  assert.ok(text.indexOf("ORDER-0") < text.indexOf("ORDER-1"));
});

test("DELETE removes only valid listed ids and their files", async () => {
  const a = await uploaded();
  const b = await uploaded();
  const res = await docs.DELETE(json("DELETE", { ids: [a.id, "../x", 42] }));
  assert.deepEqual(await res.json(), { removed: 1 });
  assert.deepEqual(readStore().documents.map((d) => d.id), [b.id]);
  assert.ok(!fs.existsSync(pdfPath(a.id)));
  assert.ok(fs.existsSync(pdfPath(b.id)));
});

test("deleting the original clears the duplicate warning on the copy", async () => {
  const a = await uploaded();
  const b = await uploaded();
  assert.ok(readStore().documents.find((d) => d.id === b.id)!.issues.some((i) => /duplicate/i.test(i.message)));
  await docs.DELETE(json("DELETE", { ids: [a.id] }));
  assert.ok(!readStore().documents[0].issues.some((i) => /duplicate/i.test(i.message)));
});

test("DELETE still removes the deleted documents' files when the duplicate re-check fails", async (t) => {
  const a = await uploaded();
  const b = await uploaded();
  t.mock.method(repo, "updateDocuments", async () => {
    throw new RepoError("conflict", "update_documents");
  });
  await assert.rejects(docs.DELETE(json("DELETE", { ids: [a.id] })), (e) => e instanceof RepoError && e.code === "conflict");
  assert.deepEqual(readStore().documents.map((d) => d.id), [b.id]);
  assert.ok(!fs.existsSync(pdfPath(a.id)), "deleted document's PDF is cleaned up");
  assert.ok(fs.existsSync(pdfPath(b.id)), "the kept document's PDF stays");
});

test("DELETE leaves every file in place when the database delete fails", async (t) => {
  const a = await uploaded();
  t.mock.method(repo, "deleteDocuments", async () => {
    throw new RepoError("unavailable", "delete_documents");
  });
  const res = await docs.DELETE(json("DELETE", { ids: [a.id] }));
  assert.equal(res.status, 503);
  assert.ok(fs.existsSync(pdfPath(a.id)));
  assert.equal(readStore().documents.length, 1);
});

test("PATCH refuses edits and review while the document is being processed", async () => {
  const d = await uploaded();
  mutateStore((db) => void (db.documents[0].status = "queued"));
  assert.equal((await doc.PATCH(json("PATCH", { invoice: d.invoice }), ctx(d.id))).status, 409);
  assert.equal((await doc.PATCH(json("PATCH", { action: "review" }), ctx(d.id))).status, 409);
  assert.equal(readStore().documents[0].status, "queued");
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
  assert.deepEqual(readStore().documents.map((d) => d.fileName), ["good.pdf"]);
});

// --- Upload resilience: one file's storage failure never aborts the batch or touches another file's PDF. ---

const SECRET = "INV-2026-0142 acct 4111111111111111 sk-live-secret"; // stands in for raw database / file error text
const uploadsDir = () => path.dirname(pdfPath(randomUUID()));
const pdfsOnDisk = () => (fs.existsSync(uploadsDir()) ? fs.readdirSync(uploadsDir()).sort() : []);
const realInsert = repo.insertDocument.bind(repo);
const realGet = repo.getDocument.bind(repo);
/** A database rejection (not-null violation, SQLSTATE 23502): the insert is known not to have committed. */
const rejected = () => Object.assign(new Error(SECRET), { code: "23502" });

/** Makes the n-th insert (1-based) of this test throw `err`; the others store normally. */
function failInsert(t: import("node:test").TestContext, nth: number, err: unknown, commitFirst = false) {
  let calls = 0;
  t.mock.method(repo, "insertDocument", async (d: Doc) => {
    if (++calls !== nth) return realInsert(d);
    if (commitFirst) await realInsert(d); // committed, but the reply was "lost"
    throw err;
  });
}
const logged = (t: import("node:test").TestContext) => t.mock.method(console, "error", () => {});
const lines = (spy: { mock: { calls: { arguments: unknown[] }[] } }) => spy.mock.calls.map((c) => c.arguments.map(String).join(" "));
/** Ids whose PDFs the background job read, i.e. the documents handed to processing. */
const processedIds = (spy: { mock: { calls: { arguments: unknown[] }[] } }) =>
  spy.mock.calls.map((c) => String(c.arguments[0])).filter((p) => p.startsWith(uploadsDir())).map((p) => path.basename(p, ".pdf"));

test("POST: a definitively rejected insert removes only that file's PDF; earlier and later files are stored and processed", async (t) => {
  const earlier = await uploaded(); // a previously accepted document must not be touched
  failInsert(t, 2, rejected());
  const log = logged(t);
  const reads = t.mock.method(fs.promises, "readFile"); // the pipeline reads PDFs through lib/files

  const res = await upload(["a.pdf", SAMPLE], ["b.pdf", SAMPLE], ["c.pdf", SAMPLE]);
  assert.equal(res.status, 201);
  const { results } = await res.json();
  assert.deepEqual(results.map((r: { fileName: string }) => r.fileName), ["a.pdf", "b.pdf", "c.pdf"]);
  assert.ok(results[0].id && results[2].id);
  assert.deepEqual(results[1], { fileName: "b.pdf", error: "The file couldn't be saved. Try again.", retry: true });

  const kept = [earlier.id, results[0].id, results[2].id];
  assert.deepEqual(readStore().documents.map((d) => d.id).sort(), [...kept].sort());
  assert.deepEqual(pdfsOnDisk(), kept.map((id) => `${id}.pdf`).sort(), "only the failed file's PDF is gone");

  await runAfter();
  assert.deepEqual(processedIds(reads).sort(), [results[0].id, results[2].id].sort(), "every accepted file, and only those, is processed");
  assert.ok(readStore().documents.every((d) => d.status === "needs_review"));
  assert.ok(lines(log).some((l) => l.includes("insert_document failed")));
  assert.ok(!lines(log).some((l) => l.includes(SECRET)) && !JSON.stringify(results).includes(SECRET), "raw error text is never logged or returned");
});

test("POST: a repository error keeps its safe message; when every file fails the response is a retryable 503", async (t) => {
  t.mock.method(repo, "insertDocument", async () => {
    throw new RepoError("unavailable", "insert_document");
  });
  logged(t);
  const res = await upload(["a.pdf", SAMPLE], ["bad.pdf", Buffer.from("x")]);
  assert.equal(res.status, 503);
  assert.deepEqual((await res.json()).results, [
    { fileName: "a.pdf", error: "Storage is temporarily unavailable. Try again shortly.", retry: true },
    { fileName: "bad.pdf", error: "Not a PDF file" }, // validation results are unchanged
  ]);
  assert.equal(pdfsOnDisk().length, 1, "an unavailable store may still commit: the PDF is kept");
  assert.equal(readStore().documents.length, 0);
});

test("POST: a failed PDF cleanup is logged safely as a possible orphan and the batch carries on", async (t) => {
  failInsert(t, 1, rejected());
  const log = logged(t);
  t.mock.method(fs, "rmSync", () => {
    throw Object.assign(new Error(`EBUSY: ${SECRET} /home/someone/data/uploads`), { code: "EBUSY" });
  });
  const res = await upload(["a.pdf", SAMPLE], ["b.pdf", SAMPLE]);
  assert.equal(res.status, 201);
  const { results } = await res.json();
  assert.equal(results[0].retry, true);
  assert.ok(results[1].id);
  const cleanup = lines(log).filter((l) => /orphaned PDF may remain/.test(l));
  assert.equal(cleanup.length, 1);
  assert.match(cleanup[0], /"category":"unavailable"/); // cleanup goes through lib/files, which reports a category only
  assert.ok(!lines(log).some((l) => l.includes(SECRET) || l.includes("someone")), "no raw error text or paths in logs");
  assert.ok(!JSON.stringify(results).includes(SECRET));
});

test("POST: an insert that committed despite an error keeps its PDF and is processed", async (t) => {
  failInsert(t, 1, new RepoError("unavailable", "insert_document"), true);
  logged(t);
  const reads = t.mock.method(fs.promises, "readFile"); // the pipeline reads PDFs through lib/files
  const res = await upload(["a.pdf", SAMPLE]);
  assert.equal(res.status, 201);
  const [r] = (await res.json()).results;
  assert.ok(r.id && !r.error);
  assert.ok(fs.existsSync(pdfPath(r.id)));
  await runAfter();
  assert.deepEqual(processedIds(reads), [r.id]);
});

test("POST: when the record can't be checked after a failed insert, the PDF is kept and flagged as a possible orphan", async (t) => {
  failInsert(t, 1, new RepoError("unavailable", "insert_document"));
  t.mock.method(repo, "getDocument", async () => {
    throw new RepoError("unavailable", "get_document");
  });
  const log = logged(t);
  const res = await upload(["a.pdf", SAMPLE]);
  assert.equal(res.status, 503);
  assert.equal((await res.json()).results[0].retry, true);
  assert.equal(pdfsOnDisk().length, 1, "never delete a PDF whose record may exist");
  assert.ok(lines(log).some((l) => /could not be checked; its PDF may be orphaned/.test(l)));
});

// --- Ambiguous insert failures: the insert may still commit, so its PDF is never deleted on a missing lookup. ---

test("isDefinitive: only database rejections and pre-send validation count as not committed", () => {
  const sql = (code: string) => toRepoError("insert_document", { code });
  assert.ok(isDefinitive(sql("23502")) && isDefinitive(sql("23505")) && isDefinitive(sql("40001")) && isDefinitive(sql("42501")));
  assert.ok(isDefinitive(new RepoError("validation", "insert_document")));
  assert.ok(!isDefinitive(sql("08006")), "connection failure");
  assert.ok(!isDefinitive(sql("57014")), "statement timeout");
  assert.ok(!isDefinitive(toRepoError("insert_document", new Error(SECRET))), "network error, no SQLSTATE");
  assert.ok(!isDefinitive(new RepoError("unavailable", "insert_document")));
  assert.ok(!isDefinitive(new RepoError("conflict", "insert_document", undefined, "outcome unknown")), "conflict without SQLSTATE");
});

test("POST: an ambiguous insert failure with no record yet keeps the PDF, is retryable, and the batch carries on", async (t) => {
  failInsert(t, 2, new Error(SECRET)); // network-style failure: no SQLSTATE
  const log = logged(t);
  const res = await upload(["a.pdf", SAMPLE], ["b.pdf", SAMPLE], ["c.pdf", SAMPLE]);
  assert.equal(res.status, 201);
  const { results } = await res.json();
  assert.ok(results[0].id && results[2].id);
  assert.deepEqual(results[1], { fileName: "b.pdf", error: "The file couldn't be saved. Try again.", retry: true });
  assert.equal(pdfsOnDisk().length, 3, "the ambiguous file's PDF is kept alongside the stored ones");
  assert.deepEqual(readStore().documents.map((d) => d.fileName).sort(), ["a.pdf", "c.pdf"]);
  assert.ok(lines(log).some((l) => /insert outcome unknown and no record found yet; its PDF is kept/.test(l)));
  assert.ok(!lines(log).some((l) => l.includes(SECRET)) && !JSON.stringify(results).includes(SECRET));
});

test("POST: an ambiguous insert failure whose lookup also fails keeps the PDF and leaks nothing", async (t) => {
  failInsert(t, 1, new Error(SECRET));
  t.mock.method(repo, "getDocument", async () => {
    throw new Error(`lookup: ${SECRET}`);
  });
  const log = logged(t);
  const res = await upload(["a.pdf", SAMPLE], ["b.pdf", SAMPLE]);
  assert.equal(res.status, 201);
  const { results } = await res.json();
  assert.equal(results[0].retry, true);
  assert.ok(results[1].id, "the next file is still stored");
  assert.equal(pdfsOnDisk().length, 2);
  assert.ok(lines(log).some((l) => /could not be checked; its PDF may be orphaned/.test(l)));
  assert.ok(!lines(log).some((l) => l.includes(SECRET)) && !JSON.stringify(results).includes(SECRET));
});

test("POST: an insert that commits after the lookup found no record still has its PDF", async (t) => {
  // The race: the client times out while the insert is still running, the lookup sees no row, then the insert commits.
  let lookupMissed!: () => void;
  const missed = new Promise<void>((r) => (lookupMissed = r));
  let lateCommit: Promise<void> | undefined;
  t.mock.method(repo, "insertDocument", async (d: Doc) => {
    lateCommit = missed.then(() => realInsert(d)); // server side keeps going and commits only after the lookup
    throw new RepoError("unavailable", "insert_document"); // what the client sees: a timeout
  });
  const lookups: unknown[] = [];
  t.mock.method(repo, "getDocument", async (u: string, id: string) => {
    const found = await realGet(u, id);
    lookups.push(found);
    lookupMissed();
    return found;
  });
  logged(t);

  const res = await upload(["a.pdf", SAMPLE]);
  assert.equal(res.status, 503);
  assert.deepEqual((await res.json()).results, [{ fileName: "a.pdf", error: "Storage is temporarily unavailable. Try again shortly.", retry: true }]);
  assert.deepEqual(lookups, [undefined], "the lookup ran before the commit and found nothing");

  await lateCommit;
  const [committed] = readStore().documents;
  assert.ok(committed, "the insert committed after all");
  assert.ok(fs.existsSync(pdfPath(committed.id)), "its PDF was not deleted");
});

test("PATCH edit re-checks duplicates on the affected copies only, never reloading every document", async (t) => {
  const a = await uploaded();
  const b = await uploaded();
  const dup = (id: string) => readStore().documents.find((d) => d.id === id)!.issues.some((i) => i.kind === "duplicate");
  assert.ok(dup(a.id) && dup(b.id));
  const unrelated: Doc = { ...a, id: randomUUID(), invoice: { ...a.invoice!, supplierName: "Unrelated Ltd" }, issues: [] };
  mutateStore((db) => void db.documents.push(unrelated));

  t.mock.method(repo, "updateDocuments", async () => { throw new Error("single-document write loaded every document"); });
  const real = repo.updateDocumentsIn.bind(repo);
  const seen: string[] = [];
  t.mock.method(repo, "updateDocumentsIn", (async (u: string, ids: string[], fn: (docs: Doc[]) => unknown) =>
    real(u, ids, (docs) => (seen.push(...docs.map((d) => d.id)), fn(docs)))) as typeof repo.updateDocumentsIn);

  const res = await doc.PATCH(json("PATCH", { invoice: { ...b.invoice!, invoiceNumber: "CHANGED-9", invoiceDate: "2020-01-02" } }), ctx(b.id));
  assert.equal(res.status, 200);
  assert.ok(!dup(b.id) && !dup(a.id), "the edit cleared the flag on both copies");
  assert.ok(seen.includes(a.id) && !seen.includes(unrelated.id), "a different supplier's invoice is never loaded");

  seen.length = 0;
  assert.equal((await doc.PATCH(json("PATCH", { action: "review" }), ctx(b.id))).status, 200);
  assert.deepEqual([...new Set(seen)], [b.id], "a review alone loads only its own document");
});

test("a JSON or empty body where a form or object is expected is a 4xx, never a crash", async () => {
  for (const body of ["null", "{}", ""]) assert.equal((await docs.POST(new Request("http://t/api/documents", { method: "POST", body }))).status, 400);
  const res = await doc.PATCH(new Request("http://t/x", { method: "PATCH", body: "null" }), { params: Promise.resolve({ id: randomUUID() }) });
  assert.equal(res.status, 404);
});

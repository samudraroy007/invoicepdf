// Background processing against a throwaway DATA_DIR (see tests/setup.mjs).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { beforeEach, test, type TestContext } from "node:test";
import { pdfPath, savePdf } from "../lib/db.ts";
import { createSupabaseFiles, files } from "../lib/files.ts";
import { repo } from "../lib/repo/index.ts";
import { mutateStore, readStore } from "./store.ts";
import { logSafe, processDocument, processMany } from "../lib/pipeline.ts";
import { emptyInvoice, type Doc } from "../lib/schema.ts";
import { buildPdf } from "./synthetic-pdf.ts";
import { mockStorage } from "./storage-mock.ts";
import { RepoError } from "../lib/repo/errors.ts";

const SAMPLE = fs.readFileSync("samples/sample-invoice.pdf");

function add(p: Partial<Doc> = {}, pdf: Buffer | null = SAMPLE): Doc {
  const at = new Date().toISOString();
  const d: Doc = { id: randomUUID(), userId: "u1", fileName: "a.pdf", size: 1, pages: 1, status: "queued", extractor: null, error: null, invoice: null, issues: [], createdAt: at, updatedAt: at, ...p };
  if (pdf) savePdf(d.id, pdf);
  mutateStore((db) => void db.documents.push(d));
  return d;
}
const get = (id: string) => readStore().documents.find((d) => d.id === id);

beforeEach(() => mutateStore((db) => Object.assign(db, { documents: [], exports: [] })));

test("queued document is extracted, validated and marked for review", async () => {
  const d = add();
  await processDocument("u1", d.id);
  const r = get(d.id)!;
  assert.equal(r.status, "needs_review");
  assert.equal(r.invoice?.total, 802.13);
  assert.equal(r.error, null);
});

test("a document already processing is not run twice", async () => {
  const d = add({ status: "processing" });
  await processDocument("u1", d.id);
  assert.equal(get(d.id)!.invoice, null);
});

test("unknown id is a no-op", async () => {
  await processDocument("u1", randomUUID());
  assert.equal(readStore().documents.length, 0);
});

test("extraction failure marks the document failed with a message", async () => {
  const d = add({}, Buffer.from("%PDF-1.4 garbage"));
  await processDocument("u1", d.id);
  const r = get(d.id)!;
  assert.equal(r.status, "failed");
  assert.ok(r.error && r.error.length > 0);
});

test("failure messages never name the extraction provider or its env var", async () => {
  const d = add({}, buildPdf([{ text: [] }])); // no text layer: the heuristic extractor's error names OPENAI_API_KEY
  await processDocument("u1", d.id);
  const r = get(d.id)!;
  assert.equal(r.status, "failed");
  assert.match(r.error!, /scanned/);
  assert.doesNotMatch(r.error!, /gemini|openrouter|openai|anthropic|claude|api_key/i);
});

test("re-extraction that reads nothing clears the old invoice's review and corrections", async () => {
  const at = new Date().toISOString();
  const old = { ...emptyInvoice(), supplierName: "Old Co", total: 5 };
  const notAnInvoice = buildPdf([{ text: ["Meeting notes", "Discuss the quarterly plan with the team", "Synthetic test document"] }]);
  const d = add({ invoice: old, review: { reviewedAt: at, corrections: [{ field: "total", from: 4, to: 5, at }] } }, notAnInvoice);
  await processDocument("u1", d.id);
  const r = get(d.id)!;
  assert.equal(r.status, "failed");
  assert.equal(r.invoice, null);
  assert.equal(r.review, undefined);
  assert.equal("review" in JSON.parse(fs.readFileSync(`${process.env.DATA_DIR}/db.json`, "utf8")).documents[0], false);
});

test("processMany handles a batch", async () => {
  const ids = [add().id, add().id, add().id, add().id];
  await processMany("u1", ids, 2);
  assert.ok(ids.every((id) => get(id)!.status === "needs_review"));
});

test("jobs interrupted for over 15 minutes become retryable failures", async () => {
  const old = new Date(Date.now() - 16 * 60 * 1000).toISOString();
  const stuck = add({ status: "processing", updatedAt: old }, null);
  const fresh = add({ status: "processing" }, null);
  await repo.listDocuments("u1");
  assert.equal(get(stuck.id)!.status, "failed");
  assert.match(get(stuck.id)!.error!, /Reprocess/);
  assert.equal(get(fresh.id)!.status, "processing");
});

test("a missing stored PDF fails with a plain message, never a server path", async () => {
  const d = add({}, null); // no file on disk
  await processDocument("u1", d.id);
  const r = get(d.id)!;
  assert.equal(r.status, "failed");
  assert.equal(r.error, "The stored PDF is missing. Delete this document and upload the file again.");
  assert.doesNotMatch(r.error!, /ENOENT|uploads|[\/]/);
});

/**
 * Stand-in for a multi-document save that gets partway (as SupabaseRepo can): changes to `target` are saved, changes
 * to any other document are dropped and the call then throws a conflict, as when a sibling's version moved.
 */
function siblingConflicts(target: string) {
  const real = repo.updateDocumentsIn;
  return async <T>(userId: string, ids: string[], fn: (docs: Doc[]) => T): Promise<T> => {
    let conflict = false;
    const r = await real(userId, ids, (docs) => {
      const before = new Map(docs.filter((d) => d.id !== target).map((d) => [d.id, JSON.stringify(d)]));
      const out = fn(docs);
      for (const d of docs) {
        const b = before.get(d.id);
        if (b === undefined || b === JSON.stringify(d)) continue;
        for (const k of Object.keys(d)) delete (d as Record<string, unknown>)[k];
        Object.assign(d, JSON.parse(b));
        conflict = true;
      }
      return out;
    });
    if (conflict) throw new RepoError("conflict", "update_documents");
    return r;
  };
}

test("a saved extraction stays saved when the duplicate re-check of a sibling conflicts", async (t) => {
  const first = add();
  await processDocument("u1", first.id);
  const copy = add();
  t.mock.method(repo, "updateDocumentsIn", siblingConflicts(copy.id));
  const logged = t.mock.method(console, "error", () => {});
  await processDocument("u1", copy.id);

  const r = get(copy.id)!;
  assert.equal(r.status, "needs_review");
  assert.equal(r.error, null);
  assert.equal(r.invoice?.total, 802.13);
  assert.ok(r.issues.some((i) => i.kind === "duplicate" && i.relatedId === first.id), "its own duplicate flag is saved");
  assert.ok(!get(first.id)!.issues.some((i) => i.kind === "duplicate"), "the sibling's flag waits for a later re-check");
  assert.equal(logged.mock.callCount(), 1);
  assert.match(String(logged.mock.calls[0].arguments[0]), /duplicate re-check of other documents failed/);
});

test("when the extraction still cannot be saved after the retries, the document is marked failed", async (t) => {
  const d = add();
  const real = repo.updateDocumentsIn;
  let n = 0;
  t.mock.method(repo, "updateDocumentsIn", async <T>(u: string, ids: string[], fn: (docs: Doc[]) => T) => {
    if (++n >= 2 && n <= 5) throw new RepoError("conflict", "update_documents"); // the extraction save, every attempt
    return real(u, ids, fn);
  });
  t.mock.method(console, "error", () => {});
  await processDocument("u1", d.id);
  assert.equal(get(d.id)!.status, "failed");
  assert.equal(get(d.id)!.invoice, null);
});

// ---------- transient version conflicts (Supabase repo under concurrent extractions) ----------

/** updateDocumentsIn throws a version conflict on the 1-based calls `lose` selects, then behaves normally. Returns the call counter. */
function conflictOn(t: TestContext, lose: (n: number) => boolean) {
  const real = repo.updateDocumentsIn.bind(repo);
  let n = 0;
  t.mock.method(repo, "updateDocumentsIn", (async (userId: string, ids: string[], fn: never) =>
    lose(++n) ? Promise.reject(new RepoError("conflict", "update_documents")) : real(userId, ids, fn)) as typeof repo.updateDocumentsIn);
  return () => n;
}

test("claim conflict is retried: the document is not left queued", async (t) => {
  t.mock.method(console, "error", () => {});
  const d = add();
  const calls = conflictOn(t, (n) => n <= 2); // claim loses twice, wins the third time
  await processDocument("u1", d.id);
  assert.equal(get(d.id)!.status, "needs_review");
  assert.ok(calls() >= 4);
});

test("claim that never wins: marked failed (Reprocess), not left queued, and nothing is thrown", async (t) => {
  t.mock.method(console, "error", () => {});
  const d = add();
  conflictOn(t, (n) => n <= 4); // all four claim attempts conflict; the best-effort failure mark then succeeds
  await processDocument("u1", d.id);
  const r = get(d.id)!;
  assert.equal(r.status, "failed");
  assert.match(r.error!, /couldn't start/);
  assert.equal(r.invoice, null);
});

test("a sibling-caused conflict while saving the result is retried, never marks the extracted document failed", async (t) => {
  t.mock.method(console, "error", () => {});
  const d = add();
  conflictOn(t, (n) => n === 2 || n === 3); // claim ok; result save conflicts twice, then saves
  await processDocument("u1", d.id);
  const r = get(d.id)!;
  assert.equal(r.status, "needs_review");
  assert.equal(r.invoice?.total, 802.13);
  assert.equal(r.error, null);
});

// ---------- PDF retrieval through the files selector (Supabase Storage mocked, never the live bucket) ----------

/** A Supabase-backed files.get over an in-memory bucket, with no PDF on local disk. */
function storageBacked(t: TestContext) {
  const m = mockStorage();
  const sb = createSupabaseFiles(m.client);
  const userId = randomUUID(); // Storage keys need UUID owners
  const d = add({ userId }, null);
  const seen: string[] = [];
  t.mock.method(files, "get", async (u: string, id: string) => {
    seen.push(get(id)!.status); // the owner-scoped claim must already have happened
    return sb.get(u, id);
  });
  t.mock.method(console, "error", () => {});
  return { m, sb, userId, d, seen };
}

test("JSON backend: extraction reads the local PDF through files.get", async (t) => {
  const spy = t.mock.method(files, "get");
  const d = add();
  await processDocument("u1", d.id);
  assert.equal(get(d.id)!.status, "needs_review");
  assert.deepEqual(spy.mock.calls.map((c) => c.arguments), [["u1", d.id]]);
});

test("Supabase backend: bytes come from Storage after the claim, and local disk is never read", async (t) => {
  const { sb, userId, d, seen } = storageBacked(t);
  await sb.put(userId, d.id, SAMPLE);
  const exists = t.mock.method(fs, "existsSync");
  const read = t.mock.method(fs, "readFileSync");
  const readAsync = t.mock.method(fs.promises, "readFile");
  await processDocument(userId, d.id);
  const r = get(d.id)!;
  assert.equal(r.status, "needs_review");
  assert.equal(r.invoice?.total, 802.13);
  assert.deepEqual(seen, ["processing"]);
  const local = pdfPath(d.id);
  for (const spy of [exists, read, readAsync]) assert.ok(!spy.mock.calls.some((c) => String(c.arguments[0]) === local), "local PDF path touched");
});

test("Supabase backend: a missing Storage PDF asks for a re-upload, with no local fallback", async (t) => {
  const { userId, d } = storageBacked(t);
  savePdf(d.id, SAMPLE); // present on disk, absent in Storage: must not be used
  await processDocument(userId, d.id);
  const r = get(d.id)!;
  assert.equal(r.status, "failed");
  assert.equal(r.error, "The stored PDF is missing. Delete this document and upload the file again.");
  assert.equal(r.invoice, null);
});

test("Supabase backend: temporary Storage failure is reprocessable, never leaks provider text, no local fallback", async (t) => {
  const { m, sb, userId, d } = storageBacked(t);
  await sb.put(userId, d.id, SAMPLE);
  savePdf(d.id, SAMPLE);
  m.state.fail = { status: 503, message: "upstream bucket secret-xyz exploded" };
  await processDocument(userId, d.id);
  let r = get(d.id)!;
  assert.equal(r.status, "failed");
  assert.equal(r.error, "File storage is temporarily unavailable. Reprocess in a few minutes.");
  assert.equal(r.invoice, null);
  assert.doesNotMatch(r.error!, /secret|bucket|supabase|\//i);
  await processDocument(userId, d.id); // Reprocess once Storage recovers
  r = get(d.id)!;
  assert.equal(r.status, "needs_review");
});

test("a configuration error from file storage gives a safe message", async (t) => {
  t.mock.method(files, "get", async () => { throw new RepoError("config", "files.get"); });
  t.mock.method(console, "error", () => {});
  const d = add();
  await processDocument("u1", d.id);
  assert.equal(get(d.id)!.error, "File storage is not configured correctly. Contact support.");
});

test("an unexpected library error shows a generic message, not its text", async (t) => {
  t.mock.method(files, "get", async () => { throw new TypeError("Cannot read properties of undefined (reading 'internalField')"); });
  t.mock.method(console, "error", () => {});
  const d = add();
  await processDocument("u1", d.id);
  assert.equal(get(d.id)!.error, "Extraction failed. Reprocess to try again.");
});

test("a provider's own error text for an unhandled status never reaches the customer", async (t) => {
  t.mock.method(files, "get", async () => { throw Object.assign(new Error("Request contains an invalid argument at input[0]"), { status: 400 }); });
  t.mock.method(console, "error", () => {});
  const d = add();
  await processDocument("u1", d.id);
  assert.equal(get(d.id)!.error, "Extraction failed. Reprocess to try again.");
});

test("logs never quote a model reply: parse and schema errors are logged by name only", async (t) => {
  let bad: unknown;
  try { JSON.parse('{"supplierName": "Secret Supplier Ltd", oops'); } catch (e) { bad = e; }
  assert.equal(logSafe(bad), "SyntaxError");
  assert.equal(logSafe(Object.assign(new Error("[{ path: ['total'], received: 'Secret' }]"), { name: "ZodError" })), "ZodError");
  assert.equal(logSafe(Object.assign(new Error("OpenRouter API error 429"), { status: 429 })), "OpenRouter API error 429 (status 429)");

  const logs = t.mock.method(console, "error", () => {});
  t.mock.method(files, "get", async () => { throw bad; });
  const d = add();
  await processDocument("u1", d.id);
  assert.doesNotMatch(JSON.stringify(logs.mock.calls.map((c) => c.arguments)), /Secret Supplier/);
});

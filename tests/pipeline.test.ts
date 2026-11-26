// Background processing against a throwaway DATA_DIR (see tests/setup.mjs).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { beforeEach, test } from "node:test";
import { listDocuments, mutate, read, savePdf } from "../lib/db.ts";
import { processDocument, processMany } from "../lib/pipeline.ts";
import type { Doc } from "../lib/schema.ts";

const SAMPLE = fs.readFileSync("samples/sample-invoice.pdf");

function add(p: Partial<Doc> = {}, pdf: Buffer | null = SAMPLE): Doc {
  const at = new Date().toISOString();
  const d: Doc = { id: randomUUID(), userId: "u1", fileName: "a.pdf", size: 1, pages: 1, status: "queued", extractor: null, error: null, invoice: null, issues: [], createdAt: at, updatedAt: at, ...p };
  if (pdf) savePdf(d.id, pdf);
  mutate((db) => void db.documents.push(d));
  return d;
}
const get = (id: string) => read().documents.find((d) => d.id === id);

beforeEach(() => mutate((db) => Object.assign(db, { documents: [], exports: [] })));

test("queued document is extracted, validated and marked for review", async () => {
  const d = add();
  await processDocument(d.id);
  const r = get(d.id)!;
  assert.equal(r.status, "needs_review");
  assert.equal(r.invoice?.total, 802.13);
  assert.equal(r.error, null);
});

test("a document already processing is not run twice", async () => {
  const d = add({ status: "processing" });
  await processDocument(d.id);
  assert.equal(get(d.id)!.invoice, null);
});

test("unknown id is a no-op", async () => {
  await processDocument(randomUUID());
  assert.equal(read().documents.length, 0);
});

test("extraction failure marks the document failed with a message", async () => {
  const d = add({}, Buffer.from("%PDF-1.4 garbage"));
  await processDocument(d.id);
  const r = get(d.id)!;
  assert.equal(r.status, "failed");
  assert.ok(r.error && r.error.length > 0);
});

test("processMany handles a batch", async () => {
  const ids = [add().id, add().id, add().id, add().id];
  await processMany(ids, 2);
  assert.ok(ids.every((id) => get(id)!.status === "needs_review"));
});

test("jobs interrupted for over 15 minutes become retryable failures", () => {
  const old = new Date(Date.now() - 16 * 60 * 1000).toISOString();
  const stuck = add({ status: "processing", updatedAt: old }, null);
  const fresh = add({ status: "processing" }, null);
  listDocuments("u1");
  assert.equal(get(stuck.id)!.status, "failed");
  assert.match(get(stuck.id)!.error!, /Reprocess/);
  assert.equal(get(fresh.id)!.status, "processing");
});

test("a missing stored PDF fails with a plain message, never a server path", async () => {
  const d = add({}, null); // no file on disk
  await processDocument(d.id);
  const r = get(d.id)!;
  assert.equal(r.status, "failed");
  assert.equal(r.error, "The stored PDF couldn't be read. Delete this document and upload the file again.");
  assert.doesNotMatch(r.error!, /ENOENT|uploads|[\/]/);
});

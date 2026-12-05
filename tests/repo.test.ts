// The JSON repository directly, against the throwaway DATA_DIR (see tests/setup.mjs).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { beforeEach, test } from "node:test";
import { repo } from "../lib/repo/index.ts";
import type { Doc, ExportRecord } from "../lib/schema.ts";
import { DB_FILE, mutateStore, readStore } from "./store.ts";

const A = randomUUID();
const B = randomUUID();

function doc(userId: string, p: Partial<Doc> = {}): Doc {
  const at = new Date().toISOString();
  return { id: randomUUID(), userId, fileName: "a.pdf", size: 1, pages: 1, status: "ready", extractor: null, error: null, invoice: null, issues: [], createdAt: at, updatedAt: at, expiresAt: new Date(Date.parse(at) + 7 * 86_400_000).toISOString(), ...p };
}
const exp = (userId: string, at = new Date().toISOString()): ExportRecord => ({ id: randomUUID(), userId, at, format: "csv", docIds: [] });

beforeEach(() => fs.rmSync(DB_FILE, { force: true }));

test("insert, get, update and delete round-trip for the owner", async () => {
  const d = doc(A);
  await repo.insertDocument(d);
  assert.deepEqual(await repo.getDocument(A, d.id), d);

  const n = await repo.updateDocuments(A, (docs) => {
    docs[0].fileName = "renamed.pdf";
    return docs.length;
  });
  assert.equal(n, 1);
  assert.equal((await repo.getDocument(A, d.id))!.fileName, "renamed.pdf");

  assert.deepEqual(await repo.deleteDocuments(A, [d.id]), [d.id]);
  assert.equal(await repo.getDocument(A, d.id), undefined);
  assert.deepEqual(readStore().documents, []);
});

test("listing is per owner and newest first", async () => {
  const old = doc(A, { createdAt: "2026-01-01T00:00:00.000Z" });
  const recent = doc(A, { createdAt: "2026-02-01T00:00:00.000Z" });
  const other = doc(B);
  for (const d of [old, recent, other]) await repo.insertDocument(d);
  assert.deepEqual((await repo.listDocuments(A)).map((d) => d.id), [recent.id, old.id]);
  assert.deepEqual((await repo.listDocuments(B)).map((d) => d.id), [other.id]);
});

test("user A cannot get, update or delete user B's documents", async () => {
  const b = doc(B);
  await repo.insertDocument(b);
  assert.equal(await repo.getDocument(A, b.id), undefined);
  assert.deepEqual(await repo.listDocuments(A), []);
  assert.equal(await repo.updateDocuments(A, (docs) => docs.length), 0); // B's document is never handed to A's callback
  assert.deepEqual(await repo.deleteDocuments(A, [b.id]), []);
  assert.deepEqual(readStore().documents, [b]);
});

test("missing, malformed and unowned ids give undefined or nothing removed", async () => {
  await repo.insertDocument(doc(A));
  assert.equal(await repo.getDocument(A, randomUUID()), undefined);
  assert.equal(await repo.getDocument(A, "../../etc/passwd"), undefined);
  assert.deepEqual(await repo.deleteDocuments(A, [randomUUID()]), []);
  assert.equal(readStore().documents.length, 1);
});

test("writes without an owner are refused and change nothing", async () => {
  await assert.rejects(repo.insertDocument(doc("")), /owner/);
  await assert.rejects(repo.updateDocuments("", () => 0), /owner/);
  await assert.rejects(repo.deleteDocuments("", []), /owner/);
  await assert.rejects(repo.addExport(exp("")), /owner/);
  assert.equal(fs.existsSync(DB_FILE), false);
});

test("an async update callback is refused before anything is saved", async () => {
  const d = doc(A);
  await repo.insertDocument(d);
  await assert.rejects(repo.updateDocuments(A, async (docs) => void (docs[0].fileName = "x.pdf")), /synchronous/);
  assert.equal((await repo.getDocument(A, d.id))!.fileName, "a.pdf");
});

test("concurrent updates are applied one after another: none is lost", async () => {
  const d = doc(A, { pages: 1 });
  await repo.insertDocument(d);
  await Promise.all(Array.from({ length: 20 }, () => repo.updateDocuments(A, (docs) => void docs[0].pages++)));
  assert.equal((await repo.getDocument(A, d.id))!.pages, 21);
});

test("exports are per owner, newest first, capped at 200 per owner", async () => {
  const bOnly = exp(B);
  await repo.addExport(bOnly);
  for (let i = 0; i < 205; i++) await repo.addExport(exp(A, new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString()));
  const mine = await repo.listExports(A);
  assert.equal(mine.length, 200);
  assert.ok(mine.every((e) => e.userId === A));
  assert.equal(mine[0].at, new Date(Date.UTC(2026, 0, 1, 0, 0, 204)).toISOString());
  assert.deepEqual(await repo.listExports(B), [bOnly]); // A's volume never pushes out B's history
});

test("an existing db.json is read as is and keeps its format and unknown fields after a write", async () => {
  const legacy = { ...doc(A), extraField: "kept" };
  const unowned = { ...doc(A) } as Partial<Doc>;
  delete unowned.userId; // stored before ownership existed
  const old = { documents: [legacy, unowned], exports: [exp(A)], note: "top-level field" };
  fs.writeFileSync(DB_FILE, JSON.stringify(old, null, 2));

  assert.deepEqual((await repo.listDocuments(A)).map((d) => d.id), [legacy.id]);
  assert.equal((await repo.listExports(A)).length, 1);

  await repo.updateDocuments(A, () => undefined);
  const raw = fs.readFileSync(DB_FILE, "utf8");
  assert.equal(raw, JSON.stringify(old, null, 2)); // byte-for-byte: no migration, no rewrite of the shape
});

test("a corrupt db.json is refused, never replaced", async () => {
  fs.writeFileSync(DB_FILE, "{ not json");
  await assert.rejects(repo.listDocuments(A));
  await assert.rejects(repo.insertDocument(doc(A)));
  assert.equal(fs.readFileSync(DB_FILE, "utf8"), "{ not json");
});

test("listing recovers only the owner's interrupted jobs; another account's stay untouched", async () => {
  const stale = new Date(Date.now() - 16 * 60 * 1000).toISOString();
  const mine = doc(A, { status: "processing", updatedAt: stale });
  const theirs = doc(B, { status: "processing", updatedAt: stale });
  mutateStore((db) => void db.documents.push(mine, theirs));

  const listed = await repo.listDocuments(A);
  assert.equal(listed[0].status, "failed");
  assert.match(listed[0].error!, /Reprocess/);
  const stored = readStore().documents;
  assert.equal(stored.find((d) => d.id === mine.id)!.status, "failed");
  assert.deepEqual(stored.find((d) => d.id === theirs.id), theirs); // status, error and updatedAt all unchanged

  await repo.getDocument(A, mine.id); // the single-document read goes through the same scoped recovery
  assert.deepEqual(readStore().documents.find((d) => d.id === theirs.id), theirs);
});

test("adding an export never trims another account's history, even one already over the cap", async () => {
  const over = Array.from({ length: 205 }, () => exp(B)); // e.g. older data written before the cap
  mutateStore((db) => void (db.exports = over));
  await repo.addExport(exp(A));
  assert.equal((await repo.listExports(B)).length, 205);
  assert.equal((await repo.listExports(A)).length, 1);
});

test("updateDocumentsIn: only the owner's listed documents reach fn and are saved; others' stay untouched", async () => {
  const [a1, a2, b1] = [doc(A), doc(A), doc(B)];
  mutateStore((db) => void db.documents.push(a1, a2, b1));
  const seen = await repo.updateDocumentsIn(A, [a1.id, b1.id, randomUUID()], (docs) => {
    for (const d of docs) d.status = "failed";
    return docs.map((d) => d.id);
  });
  assert.deepEqual(seen, [a1.id]); // B's id given by A is simply absent
  const stored = readStore().documents;
  assert.equal(stored.find((d) => d.id === a1.id)!.status, "failed");
  assert.deepEqual(stored.find((d) => d.id === a2.id), a2);
  assert.deepEqual(stored.find((d) => d.id === b1.id), b1);
  await assert.rejects(repo.updateDocumentsIn("", [a1.id], () => 0), /owner/);
  await assert.rejects(repo.updateDocumentsIn(A, [a1.id], async () => 0), /synchronous/);
  const lease = { jobId: randomUUID(), worker: "w", attempt: 1, documentId: a1.id };
  await assert.rejects(repo.updateDocumentsIn(A, [a1.id], () => 0, lease), /DATA_STORE=supabase/); // never an unfenced worker save
});

test("listInvoiceSuppliers and listFlagging see only the owner's documents", async () => {
  const inv = { supplierName: "Acme" } as Doc["invoice"];
  const a1 = doc(A, { invoice: inv });
  const a2 = doc(A, { issues: [{ field: "invoiceNumber", kind: "duplicate", message: "dup", severity: "warning", relatedId: a1.id }] });
  const b1 = doc(B, { invoice: inv, issues: a2.issues });
  mutateStore((db) => void db.documents.push(a1, a2, b1));
  assert.deepEqual(await repo.listInvoiceSuppliers(A), [{ id: a1.id, supplierName: "Acme" }]);
  assert.deepEqual(await repo.listFlagging(A, a1.id), [a2.id]);
  assert.deepEqual(await repo.listFlagging(B, a1.id), [b1.id]);
});

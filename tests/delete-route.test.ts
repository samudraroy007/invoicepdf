// Bulk DELETE over the files selector. Supabase Storage is an in-memory mock; never the live bucket.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { beforeEach, test, type TestContext } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import * as docs from "../app/api/documents/route.ts";
import { pdfPath, savePdf } from "../lib/db.ts";
import { createSupabaseFiles, files } from "../lib/files.ts";
import { RepoError } from "../lib/repo/errors.ts";
import { repo } from "../lib/repo/index.ts";
import type { Doc } from "../lib/schema.ts";
import { mockStorage } from "./storage-mock.ts";
import { mutateStore, readStore } from "./store.ts";
import { signInAs, USER_A, USER_B } from "./supabase-server-stub.mjs";

const PDF = Buffer.from("%PDF-1.4 test");
const del = (ids: unknown) =>
  docs.DELETE(new Request("http://test.local", { method: "DELETE", body: JSON.stringify({ ids }), headers: { "content-type": "application/json" } }));

function add(userId = USER_A): Doc {
  const at = new Date().toISOString();
  const d: Doc = { id: randomUUID(), userId, fileName: "invoice.pdf", size: PDF.length, pages: 1, status: "needs_review", extractor: null, error: null, invoice: null, issues: [], createdAt: at, updatedAt: at };
  mutateStore((db) => void db.documents.push(d));
  return d;
}
const ids = () => readStore().documents.map((d) => d.id);

/** files.remove backed by the Supabase adapter over a mock bucket; local fs deletes are spied on. */
function storageBacked(t: TestContext) {
  const m = mockStorage();
  const sb = createSupabaseFiles(m.client as SupabaseClient);
  const remove = t.mock.method(files, "remove", (u: string, id: string) => sb.remove(u, id));
  const rm = [t.mock.method(fs, "rmSync"), t.mock.method(fs, "unlinkSync"), t.mock.method(fs.promises, "rm"), t.mock.method(fs.promises, "unlink")];
  return { m, sb, remove, rm };
}

function assertSafe(text: string) {
  assert.doesNotMatch(text, /secret|bucket|supabase|\.pdf|[\\/]tmp|pdf2xl|DATA_DIR|service_role|sb_|exploded|[0-9a-f]{8}-[0-9a-f-]{27}\//i);
}

beforeEach(() => {
  signInAs(USER_A);
  mutateStore((db) => Object.assign(db, { documents: [], exports: [] }));
});

test("JSON backend: the owner deletes their document and the same local PDF as before; archive PDFs stay", async () => {
  const a = add();
  const b = add();
  const archive = randomUUID(); // a local PDF with no record, like the historical JSON archive
  for (const id of [a.id, b.id, archive]) savePdf(id, PDF);
  const res = await del([a.id, "../x", 42]);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { removed: 1 });
  assert.deepEqual(ids(), [b.id]);
  assert.ok(!fs.existsSync(pdfPath(a.id)));
  assert.ok(fs.existsSync(pdfPath(b.id)));
  assert.ok(fs.existsSync(pdfPath(archive)));
});

test("another user cannot delete the document or its PDF; signed-out is 401", async (t) => {
  const a = add(USER_A);
  savePdf(a.id, PDF);
  const remove = t.mock.method(files, "remove");
  signInAs(USER_B);
  assert.deepEqual(await (await del([a.id])).json(), { removed: 0 });
  signInAs(null);
  assert.equal((await del([a.id])).status, 401);
  assert.equal(remove.mock.callCount(), 0);
  assert.deepEqual(ids(), [a.id]);
  assert.ok(fs.existsSync(pdfPath(a.id)));
});

test("Supabase backend: removes the owner's object after the database delete, with no local fs deletion", async (t) => {
  const { m, sb, remove, rm } = storageBacked(t);
  const a = add();
  const other = add(USER_B);
  await sb.put(USER_A, a.id, PDF);
  await sb.put(USER_B, other.id, PDF);
  const order: string[] = [];
  const dbDelete = repo.deleteDocuments.bind(repo);
  t.mock.method(repo, "deleteDocuments", async (u: string, x: string[]) => {
    const r = await dbDelete(u, x);
    order.push("db");
    return r;
  });
  remove.mock.mockImplementation(async (u: string, id: string) => {
    order.push("storage");
    assert.ok(!ids().includes(id), "record already gone");
    return sb.remove(u, id);
  });
  assert.deepEqual(await (await del([a.id, other.id, randomUUID()])).json(), { removed: 1 });
  assert.deepEqual(remove.mock.calls.map((c) => c.arguments), [[USER_A, a.id]]); // only confirmed ids, owner from the session
  assert.deepEqual(order, ["db", "storage"]);
  assert.ok(!m.objects.has(`${USER_A}/${a.id}.pdf`));
  assert.ok(m.objects.has(`${USER_B}/${other.id}.pdf`));
  for (const s of rm) assert.equal(s.mock.callCount(), 0, "local fs deletion attempted");
});

test("a database delete failure removes no PDFs", async (t) => {
  const a = add();
  const { remove } = storageBacked(t);
  t.mock.method(repo, "deleteDocuments", async () => {
    throw new RepoError("unavailable", "delete_documents");
  });
  const logs = t.mock.method(console, "error", () => {});
  const res = await del([a.id]);
  assert.equal(res.status, 503);
  assertSafe(JSON.stringify(await res.json()));
  assert.equal(remove.mock.callCount(), 0);
  assert.deepEqual(ids(), [a.id]);
  assert.match(String(logs.mock.calls[0].arguments[0]), /delete_documents failed: unavailable/);
});

test("a delete aborted as a deadlock victim (40P01) answers 409 try-again and removes no PDFs", async (t) => {
  const a = add();
  const { remove } = storageBacked(t);
  t.mock.method(console, "error", () => {});
  t.mock.method(repo, "deleteDocuments", async () => { throw Object.assign(new Error("deadlock detected"), { code: "40P01" }); });
  const res = await del([a.id]);
  assert.equal(res.status, 409);
  const body = await res.json();
  assert.equal(body.retry, true);
  assert.doesNotMatch(JSON.stringify(body), /deadlock/);
  assert.equal(remove.mock.callCount(), 0);
});

test("Storage failures keep the delete successful, don't stop other cleanups, and log only safe fields", async (t) => {
  const { m, sb, remove } = storageBacked(t);
  const logs = t.mock.method(console, "error", () => {});
  const [a, b, c] = [add(), add(), add()];
  for (const d of [a, b, c]) await sb.put(USER_A, d.id, PDF);
  remove.mock.mockImplementation(async (u: string, id: string) => {
    if (id === a.id) throw new Error(`sb_secret_123 bucket ${u}/${id}.pdf exploded`); // raw, unexpected
    if (id === b.id) m.state.fail = { status: 503, message: `upstream bucket secret-xyz ${u}/${id}.pdf exploded` };
    return sb.remove(u, id);
  });
  const res = await del([a.id, b.id, c.id]);
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.deepEqual(JSON.parse(body), { removed: 3 });
  assert.equal(remove.mock.callCount(), 3);
  assert.ok(!m.objects.has(`${USER_A}/${c.id}.pdf`), "the later cleanup still ran");
  assert.deepEqual(ids(), []);

  const lines = logs.mock.calls.map((x) => String(x.arguments[0]));
  assert.equal(lines.length, 2);
  const entries = lines.map((l) => JSON.parse(l.match(/\{.*\}/)![0]));
  assert.deepEqual(entries.map((e) => [e.documentId, e.userId, e.category]).sort(), [[a.id, USER_A, "unknown"], [b.id, USER_A, "unavailable"]].sort());
  for (const e of entries) assert.ok(!Number.isNaN(Date.parse(e.at)));
  assertSafe(body + JSON.stringify(lines));
});

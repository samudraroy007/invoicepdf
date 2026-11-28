// PDF preview/download route over the files selector. Supabase Storage is an in-memory mock; never the live bucket.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { beforeEach, test, type TestContext } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import * as file from "../app/api/documents/[id]/file/route.ts";
import { pdfPath, savePdf } from "../lib/db.ts";
import { createSupabaseFiles, files } from "../lib/files.ts";
import { RepoError } from "../lib/repo/errors.ts";
import type { Doc } from "../lib/schema.ts";
import { mockStorage } from "./storage-mock.ts";
import { mutateStore } from "./store.ts";
import { signInAs, USER_A, USER_B } from "./supabase-server-stub.mjs";

const SAMPLE = fs.readFileSync("samples/sample-invoice.pdf");
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const GET = (id: string) => file.GET(new Request("http://test.local"), ctx(id));

function add(userId = USER_A): Doc {
  const at = new Date().toISOString();
  const d: Doc = { id: randomUUID(), userId, fileName: 'inv"oice.pdf', size: SAMPLE.length, pages: 1, status: "needs_review", extractor: null, error: null, invoice: null, issues: [], createdAt: at, updatedAt: at };
  mutateStore((db) => void db.documents.push(d));
  return d;
}

/** files.stream backed by the Supabase adapter over a mock bucket that records every bucket method touched. */
function storageBacked(t: TestContext) {
  const m = mockStorage();
  const used: string[] = [];
  const from = m.client.storage.from.bind(m.client.storage);
  const client = { storage: { from: (b: string) => new Proxy(from(b), { get: (o, k) => (used.push(String(k)), Reflect.get(o, k)) }) } } as unknown as SupabaseClient;
  const sb = createSupabaseFiles(client);
  t.mock.method(files, "stream", (u: string, id: string) => sb.stream(u, id));
  const logs = t.mock.method(console, "error", () => {});
  return { m, sb, used, logs };
}

async function assertSafe(res: Response, logs?: { mock: { calls: { arguments: unknown[] }[] } }) {
  const text = await res.text() + JSON.stringify([...res.headers]) + JSON.stringify(logs?.mock.calls.map((c) => c.arguments) ?? []);
  assert.doesNotMatch(text, /secret|bucket|supabase|\.pdf|[0-9a-f]{8}-|[\\/]tmp|pdf2xl|DATA_DIR|service_role|key/i);
}

beforeEach(() => {
  signInAs(USER_A);
  mutateStore((db) => Object.assign(db, { documents: [], exports: [] }));
});

test("JSON backend: the owner gets the local PDF bytes with the private inline headers", async () => {
  const d = add();
  savePdf(d.id, SAMPLE);
  const res = await GET(d.id);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/pdf");
  assert.equal(res.headers.get("content-disposition"), 'inline; filename="invoice.pdf"');
  assert.equal(res.headers.get("cache-control"), "private, no-store");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.ok(Buffer.from(await res.arrayBuffer()).equals(SAMPLE));
});

test("the PDF is streamed, never read whole into memory", async (t) => {
  const d = add();
  savePdf(d.id, SAMPLE);
  const readFile = t.mock.method(fs.promises, "readFile");
  const get = t.mock.method(files, "get");
  const res = await GET(d.id);
  assert.ok(res.body, "a streamed body");
  assert.ok(Buffer.from(await res.arrayBuffer()).equals(SAMPLE));
  assert.equal(get.mock.callCount(), 0);
  assert.ok(!readFile.mock.calls.some((c) => String(c.arguments[0]) === pdfPath(d.id)));
});

test("another user gets 404 even with the document's UUID, and no bytes are fetched", async (t) => {
  const d = add(USER_A);
  savePdf(d.id, SAMPLE);
  const spy = t.mock.method(files, "stream");
  signInAs(USER_B);
  assert.equal((await GET(d.id)).status, 404);
  signInAs(null);
  assert.equal((await GET(d.id)).status, 401);
  assert.equal(spy.mock.callCount(), 0);
});

test("Supabase backend: bytes come from Storage under the owner's key, using download only", async (t) => {
  const { sb, m, used } = storageBacked(t);
  const d = add();
  await sb.put(USER_A, d.id, SAMPLE);
  used.length = 0;
  const res = await GET(d.id);
  assert.equal(res.status, 200);
  assert.ok(Buffer.from(await res.arrayBuffer()).equals(SAMPLE));
  assert.ok(m.objects.has(`${USER_A}/${d.id}.pdf`));
  assert.deepEqual(used, ["download"]); // never getPublicUrl / createSignedUrl(s)
});

test("Supabase backend: a missing object is 404 even though a local copy exists (no fallback)", async (t) => {
  const { logs } = storageBacked(t);
  const d = add();
  savePdf(d.id, SAMPLE);
  const spies = [t.mock.method(fs.promises, "readFile"), t.mock.method(fs, "readFileSync"), t.mock.method(fs, "existsSync")];
  const res = await GET(d.id);
  assert.equal(res.status, 404);
  for (const s of spies) assert.ok(!s.mock.calls.some((c) => String(c.arguments[0]) === pdfPath(d.id)), "local PDF touched");
  await assertSafe(res, logs);
});

test("Supabase backend: a temporary Storage failure is a generic 503 with no provider text", async (t) => {
  const { sb, m, logs } = storageBacked(t);
  const d = add();
  await sb.put(USER_A, d.id, SAMPLE);
  m.state.fail = { status: 503, message: `upstream bucket secret-xyz at ${pdfPath(d.id)} exploded` };
  const res = await GET(d.id);
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("cache-control"), "private, no-store");
  await assertSafe(res, logs);
});

test("a configuration failure is a generic 500", async (t) => {
  const logs = t.mock.method(console, "error", () => {});
  t.mock.method(files, "stream", async () => { throw new RepoError("config", "files.stream"); });
  const d = add();
  const res = await GET(d.id);
  assert.equal(res.status, 500);
  await assertSafe(res, logs);
});

test("an unexpected error is a generic 500 that leaks neither its message nor a path", async (t) => {
  const logs = t.mock.method(console, "error", () => {});
  const d = add();
  t.mock.method(files, "stream", async () => { throw new Error(`ENOSPC secret key sb_secret_123 ${pdfPath(d.id)}`); });
  const res = await GET(d.id);
  assert.equal(res.status, 500);
  await assertSafe(res, logs);
});

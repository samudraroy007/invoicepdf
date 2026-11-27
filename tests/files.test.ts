// PDF file backend selector and adapters: local folder (DATA_DIR from tests/setup) and an in-memory Storage mock.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { test } from "node:test";
import { pdfPath } from "../lib/db.ts";
import { createSupabaseFiles, files, localFiles, selectFiles } from "../lib/files.ts";
import { RepoError } from "../lib/repo/errors.ts";
import { BUCKET } from "../lib/storage.ts";
import { mockStorage } from "./storage-mock.ts";

const U = "a1111111-1111-4111-8111-111111111111";
const PDF = Buffer.from("%PDF-1.4 fake");
const code = (p: Promise<unknown>) => p.then(() => "ok", (e) => (e instanceof RepoError ? e.code : "other"));
const isCode = (c: string) => (e: unknown) => e instanceof RepoError && e.code === c;

test("selection follows DATA_STORE like selectRepo", () => {
  assert.equal(files, localFiles); // tests/setup unsets DATA_STORE
  assert.equal(selectFiles(), localFiles);
  assert.equal(selectFiles("json"), localFiles);
  const supa = selectFiles("supabase", "sb_secret_FAKE_test_value_123");
  assert.notEqual(supa, localFiles);
  assert.throws(() => selectFiles("supabase", undefined), isCode("config"));
  assert.throws(() => selectFiles("postgres"), (e) => isCode("config")(e) && /DATA_STORE must be/.test((e as Error).message));
  assert.throws(() => selectFiles("JSON"), isCode("config"));
});

test("local adapter uses the lib/db folder", async () => {
  const id = randomUUID();
  await localFiles.put(U, id, PDF);
  assert.deepEqual(fs.readFileSync(pdfPath(id)), PDF);
  assert.deepEqual(await localFiles.get(U, id), PDF);
  await localFiles.put("local", id, Buffer.from("%PDF new")); // existing behavior: overwrite, any owner id
  assert.deepEqual(await localFiles.get(U, id), Buffer.from("%PDF new"));
  await localFiles.remove(U, id);
  assert.equal(fs.existsSync(pdfPath(id)), false);
  await localFiles.remove(U, id); // idempotent
  assert.equal(await code(localFiles.get(U, id)), "not_found");
});

test("supabase adapter stores under <user>/<doc>.pdf without overwriting", async () => {
  const m = mockStorage();
  const f = createSupabaseFiles(m.client);
  const id = randomUUID();
  await f.put(U, id, PDF);
  assert.deepEqual([...m.objects.keys()], [`${U}/${id}.pdf`]);
  assert.deepEqual(m.calls.upserts, [false]);
  assert.deepEqual(new Set(m.calls.buckets), new Set([BUCKET]));
  assert.deepEqual(await f.get(U, id), PDF);
  assert.equal(await code(f.get(randomUUID(), id)), "not_found"); // another owner's key
  assert.equal(await code(f.put(U, id, Buffer.from("other"))), "conflict");
  await f.remove(U, id);
  assert.equal(m.objects.size, 0);
  await f.remove(U, id);
});

test("invalid ids are rejected before touching any backend", async () => {
  const m = mockStorage();
  const f = createSupabaseFiles(m.client);
  const D = randomUUID();
  const bad = ["", "../x", `${D}/x`, D.toUpperCase().replace(/-/g, "_"), `${D}.pdf`, null as unknown as string];
  for (const id of bad)
    for (const a of [localFiles, f]) {
      assert.equal(await code(a.put(U, id, PDF)), "validation", String(id));
      assert.equal(await code(a.get(U, id)), "validation");
      assert.equal(await code(a.remove(U, id)), "validation");
    }
  // Storage keys need a UUID owner too, and a ready-made key is never accepted as a document id.
  for (const owner of ["local", "", `${U}/..`]) assert.equal(await code(f.put(owner, D, PDF)), "validation");
  assert.equal(await code(f.get(U, `${U}/${D}.pdf`)), "validation");
  assert.equal(m.calls.buckets.length, 0);
});

test("no fallback between backends", async () => {
  const m = mockStorage();
  const f = createSupabaseFiles(m.client);
  const id = randomUUID();
  await localFiles.put(U, id, PDF);
  assert.equal(await code(f.get(U, id)), "not_found"); // present locally, absent in Storage
  m.state.fail = { status: 500, message: "boom" };
  const other = randomUUID();
  assert.equal(await code(f.put(U, other, PDF)), "unavailable");
  assert.equal(fs.existsSync(pdfPath(other)), false);
  await f.put(U, other, PDF);
  assert.equal(await code(localFiles.get(U, other)), "not_found");
  await localFiles.remove(U, id);
});

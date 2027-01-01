// POST /api/documents over the files selector. Supabase Storage is an in-memory mock (tests/storage-mock.ts); never
// the live bucket. Database-side failures on the JSON backend are covered in tests/api.test.ts.
import assert from "node:assert/strict";
import crypto, { randomUUID } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { beforeEach, test, type TestContext } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import * as docs from "../app/api/documents/route.ts";
import { pdfPath, savePdf } from "../lib/db.ts";
import { MAX_MB, STORAGE_MAX_MB, uploadLimitMb } from "../lib/extract.ts";
import { createSupabaseFiles, files, localFiles, putOutcome } from "../lib/files.ts";
import { RepoError } from "../lib/repo/errors.ts";
import { repo } from "../lib/repo/index.ts";
import { docToRows } from "../lib/repo/mappers.ts";
import { pdfKey } from "../lib/storage.ts";
import type { Doc } from "../lib/schema.ts";
import { runAfter } from "./next-server-stub.mjs";
import { mockStorage } from "./storage-mock.ts";
import { buildPdf, DIGITAL_INVOICE } from "./synthetic-pdf.ts";
import { mutateStore, readStore } from "./store.ts";
import { signInAs, USER_A, USER_B } from "./supabase-server-stub.mjs";

const SAMPLE = fs.readFileSync("samples/sample-invoice.pdf");
const SECRET = "sk-live-secret https://proj.supabase.co/storage/v1/object/documents";
const uploadsDir = () => path.dirname(pdfPath(randomUUID()));
const onDisk = () => (fs.existsSync(uploadsDir()) ? fs.readdirSync(uploadsDir()).sort() : []);

async function upload(files_: [string, Buffer][], extra: Record<string, string> = {}) {
  const fd = new FormData();
  for (const [name, buf] of files_) fd.append("files", new File([new Uint8Array(buf)], name, { type: "application/pdf" }));
  for (const [k, v] of Object.entries(extra)) fd.append(k, v);
  const res = await docs.POST(new Request("http://test.local/api/documents", { method: "POST", body: fd }));
  return { status: res.status, results: (await res.json()).results as { fileName: string; id?: string; error?: string; retry?: boolean; hold?: unknown }[] };
}

/** The route's `files` backed by the Supabase adapter over a mock bucket, with every call and local write spied on. */
function supabase(t: TestContext) {
  const m = mockStorage();
  const sb = createSupabaseFiles(m.client as SupabaseClient);
  return {
    m,
    put: t.mock.method(files, "put", (u: string, id: string, b: Buffer) => sb.put(u, id, b)),
    get: t.mock.method(files, "get", (u: string, id: string) => sb.get(u, id)),
    remove: t.mock.method(files, "remove", (u: string, id: string) => sb.remove(u, id)),
    writes: [t.mock.method(fs, "writeFileSync"), t.mock.method(fs.promises, "writeFile")],
    insert: t.mock.method(repo, "insertDocument"),
  };
}
const logged = (t: TestContext) => t.mock.method(console, "error", () => {});
const lines = (spy: { mock: { calls: { arguments: unknown[] }[] } }) => spy.mock.calls.map((c) => c.arguments.map(String).join(" "));
const args = (spy: { mock: { calls: { arguments: unknown[] }[] } }) => spy.mock.calls.map((c) => c.arguments.slice(0, 2));
const stored = () => readStore().documents;

beforeEach(() => {
  signInAs(USER_A);
  fs.rmSync(uploadsDir(), { recursive: true, force: true });
  mutateStore((db) => Object.assign(db, { documents: [], exports: [] }));
});

test("JSON backend: uploads still land in the local folder, are processed, and archive PDFs stay untouched", async () => {
  const archive = randomUUID(); // a local PDF with no record, like the historical JSON archive
  savePdf(archive, Buffer.from("%PDF archive"));
  const { status, results } = await upload([["a.pdf", SAMPLE]]);
  assert.equal(status, 201);
  assert.deepEqual(fs.readFileSync(pdfPath(results[0].id!)), SAMPLE);
  assert.deepEqual(fs.readFileSync(pdfPath(archive)), Buffer.from("%PDF archive"));
  await runAfter();
  assert.equal(stored()[0].status, "needs_review");
});

test("Supabase: files.put stores under the owner's key (= storage_path), upsert off, nothing local; then processed", async (t) => {
  const s = supabase(t);
  const forged = { userId: USER_B, user_id: USER_B, id: randomUUID(), key: `${USER_B}/x.pdf`, storage_path: `${USER_B}/x.pdf` };
  const { status, results } = await upload([["a.pdf", SAMPLE], ["b.pdf", SAMPLE]], forged);
  assert.equal(status, 201);
  const ids = results.map((r) => r.id!);
  assert.deepEqual(args(s.put), ids.map((id) => [USER_A, id]), "owner from the session, fresh ids; browser fields ignored");
  assert.ok(!ids.includes(forged.id));
  assert.deepEqual([...s.m.objects.keys()].sort(), ids.map((id) => `${USER_A}/${id}.pdf`).sort());
  for (const d of stored()) {
    assert.equal(d.userId, USER_A);
    assert.equal(docToRows(d).document.storage_path, pdfKey(USER_A, d.id));
    assert.deepEqual(s.m.objects.get(pdfKey(USER_A, d.id))!.bytes, SAMPLE);
  }
  assert.ok(s.m.calls.upserts.every((u) => u === false) && s.m.calls.upserts.length === 2);
  const local = s.writes.flatMap((w) => w.mock.calls.map((c) => String(c.arguments[0]))).filter((p) => p.startsWith(uploadsDir()));
  assert.ok(local.length === 0 && onDisk().length === 0, "the uploads folder is never written (metadata JSON is, on this test backend)");

  await runAfter();
  assert.deepEqual(args(s.get).sort(), ids.map((id) => [USER_A, id]).sort());
  assert.ok(stored().every((d) => d.status === "needs_review"));
});

test("Supabase: another user's upload goes under their own key and is invisible to the first user", async (t) => {
  const s = supabase(t);
  signInAs(USER_B);
  const { results } = await upload([["b.pdf", SAMPLE]], { userId: USER_A });
  assert.deepEqual([...s.m.objects.keys()], [`${USER_B}/${results[0].id}.pdf`]);
  assert.equal((await repo.listDocuments(USER_A)).length, 0);
  assert.equal((await repo.getDocument(USER_A, results[0].id!)), undefined);
  signInAs(null);
  assert.equal((await docs.POST(new Request("http://test.local", { method: "POST", body: new FormData() }))).status, 401);
  assert.equal(s.put.mock.callCount(), 1);
});

test("Supabase: an invalid PDF never reaches Storage or the database", async (t) => {
  const s = supabase(t);
  const { status, results } = await upload([["bad.pdf", Buffer.from("not a pdf")]]);
  assert.equal(status, 400);
  assert.deepEqual(results, [{ fileName: "bad.pdf", error: "Not a PDF file" }]);
  assert.equal(s.put.mock.callCount(), 0);
  assert.equal(s.insert.mock.callCount(), 0);
});

test("Supabase: a definitive Storage rejection inserts nothing, cleans nothing and is not retryable", async (t) => {
  const s = supabase(t);
  logged(t);
  s.m.state.fail = { status: 400, statusCode: "413", message: `Payload too large ${SECRET}` };
  const { status, results } = await upload([["a.pdf", SAMPLE]]);
  assert.equal(status, 400);
  assert.equal(results[0].retry, undefined);
  assert.match(results[0].error!, /rejected by storage/);
  assert.equal(s.insert.mock.callCount(), 0);
  assert.equal(s.remove.mock.callCount(), 0);
  assert.equal(stored().length, 0);
});

for (const [why, fail] of [
  ["a network error", new Error(SECRET)],
  ["a timeout", Object.assign(new Error(SECRET), { name: "AbortError" })],
  ["a 5xx", { status: 503, statusCode: "503", message: SECRET }],
] as const)
  test(`Supabase: an ambiguous Storage failure (${why}) inserts nothing, never cleans up, logs safely and the batch carries on`, async (t) => {
    const s = supabase(t);
    const log = logged(t);
    s.m.state.fail = fail;
    const { status, results } = await upload([["a.pdf", SAMPLE], ["b.pdf", SAMPLE]]);
    assert.equal(status, 201);
    assert.deepEqual({ ...results[0] }, { fileName: "a.pdf", error: "Storage is temporarily unavailable. Try again shortly.", retry: true });
    assert.ok(results[1].id, "the next file is still stored");
    assert.equal(s.insert.mock.callCount(), 1);
    assert.equal(s.remove.mock.callCount(), 0, "the object may exist: never removed");
    assert.deepEqual(stored().map((d) => d.fileName), ["b.pdf"]);

    const line = lines(log).find((l) => l.startsWith("[upload] PDF store failed"))!;
    const event = JSON.parse(line.slice(line.indexOf("{")));
    assert.equal(event.userId, USER_A);
    assert.equal(event.category, "unavailable");
    assert.equal(event.outcome, "ambiguous");
    assert.match(event.documentId, /^[0-9a-f-]{36}$/);
    assert.ok(!Number.isNaN(Date.parse(event.at)));
    assert.ok(!lines(log).some((l) => l.includes("sk-live") || l.includes("supabase.co")) && !JSON.stringify(results).includes("sk-live"));

    await runAfter();
    assert.deepEqual(args(s.get), [[USER_A, results[1].id]], "only the persisted document is processed");
  });

test("Supabase: a duplicate key never overwrites, inserts nothing and deletes nothing", async (t) => {
  const s = supabase(t);
  const log = logged(t);
  const id = randomUUID();
  s.m.objects.set(pdfKey(USER_A, id), { bytes: Buffer.from("%PDF existing") });
  const uuid = t.mock.method(crypto, "randomUUID", () => id, { times: 1 });
  syncBuiltinESMExports(); // the route's named import of randomUUID follows the mock
  try {
    const { status, results } = await upload([["a.pdf", SAMPLE]]);
    assert.equal(status, 503);
    assert.equal(results[0].retry, true);
  } finally {
    uuid.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(s.m.objects.get(pdfKey(USER_A, id))!.bytes, Buffer.from("%PDF existing"));
  assert.deepEqual(s.m.calls.upserts, [false]);
  assert.equal(s.insert.mock.callCount(), 0);
  assert.equal(s.remove.mock.callCount(), 0);
  assert.ok(lines(log).some((l) => l.includes('"category":"conflict"')));
});

test("Storage errors: a duplicate reported as HTTP 400 with API code 409 is a conflict, not a validation failure", async () => {
  const m = mockStorage();
  const sb = createSupabaseFiles(m.client as SupabaseClient);
  m.state.fail = { status: 400, statusCode: "409", error: "Duplicate", message: "The resource already exists" };
  const e = await sb.put(USER_A, randomUUID(), SAMPLE).catch((x) => x);
  assert.equal(putOutcome(e), "conflict");
  m.state.fail = { status: 400, statusCode: "404", message: "Bucket not found" };
  assert.equal(putOutcome(await sb.put(USER_A, randomUUID(), SAMPLE).catch((x) => x)), "config");
  assert.equal(putOutcome(new Error("anything else")), "ambiguous");
});

for (const [why, fail, want] of [
  ["HTTP 400 with statusCode 409", { status: 400, statusCode: "409", message: "dup" }, "conflict"],
  ["HTTP 409", { status: 409, message: "dup" }, "conflict"],
  ["HTTP 400 with statusCode 400", { status: 400, statusCode: "400", message: "bad" }, "invalid"],
  ["code ResourceAlreadyExists without a numeric statusCode", { status: 400, code: "ResourceAlreadyExists", message: "dup" }, "conflict"],
  ["a network error with no status", { message: "fetch failed" }, "ambiguous"],
] as const) {
  test(`Storage errors: ${why} is classified as ${want}`, async () => {
    const m = mockStorage();
    m.state.fail = { ...fail };
    const e = await createSupabaseFiles(m.client as SupabaseClient).put(USER_A, randomUUID(), SAMPLE).catch((x) => x);
    assert.equal(putOutcome(e), want);
    if (want === "ambiguous") assert.equal(e.code, "unavailable");
  });
}

for (const [why, failPut] of [
  ["a missing service key", (s: ReturnType<typeof supabase>) => s.put.mock.mockImplementation(async () => { throw new RepoError("config", "supabase_admin", undefined, "SUPABASE_SERVICE_ROLE_KEY is not set."); })],
  ["a permission failure", (s: ReturnType<typeof supabase>) => void (s.m.state.fail = { status: 403, statusCode: "403", message: SECRET })],
] as const)
  test(`Supabase: a Storage configuration failure (${why}) is a safe server error with no insert or cleanup`, async (t) => {
    const s = supabase(t);
    const log = logged(t);
    failPut(s);
    const { status, results } = await upload([["a.pdf", SAMPLE]]);
    assert.equal(status, 500);
    assert.deepEqual({ ...results[0] }, { fileName: "a.pdf", error: "File storage is not configured correctly. Contact support." });
    assert.equal(s.insert.mock.callCount(), 0);
    assert.equal(s.remove.mock.callCount(), 0);
    assert.ok(lines(log).some((l) => l.includes('"category":"config"') && l.includes('"outcome":"config"')));
    assert.ok(!lines(log).some((l) => l.includes("SUPABASE_SERVICE_ROLE_KEY") || l.includes("sk-live")));
  });

test("Supabase: a definitively failed insert removes only that object; the rest of the batch is stored and processed", async (t) => {
  const s = supabase(t);
  logged(t);
  const original = repo.insertDocument.bind(repo);
  let n = 0;
  s.insert.mock.restore();
  t.mock.method(repo, "insertDocument", async (d: Doc) => {
    if (++n === 2) throw Object.assign(new Error(SECRET), { code: "23502" }); // database rejection: not committed
    return original(d);
  });

  const { status, results } = await upload([["a.pdf", SAMPLE], ["b.pdf", SAMPLE], ["c.pdf", SAMPLE]]);
  assert.equal(status, 201);
  assert.equal(results[1].retry, true);
  assert.equal(s.put.mock.callCount(), 3);
  assert.equal(s.remove.mock.callCount(), 1);
  assert.deepEqual(s.remove.mock.calls[0].arguments.slice(0, 2), [USER_A, s.put.mock.calls[1].arguments[1]]);
  assert.deepEqual([...s.m.objects.keys()].sort(), [results[0].id, results[2].id].map((id) => pdfKey(USER_A, id!)).sort());
  await runAfter();
  assert.deepEqual(args(s.get).map((a) => a[1]).sort(), [results[0].id, results[2].id].sort());
});

test("Supabase: a failed cleanup after a rejected insert is logged safely and the batch carries on", async (t) => {
  const s = supabase(t);
  const log = logged(t);
  const original = repo.insertDocument.bind(repo);
  let n = 0;
  s.insert.mock.restore();
  t.mock.method(repo, "insertDocument", async (d: Doc) => {
    if (++n === 1) throw Object.assign(new Error(SECRET), { code: "23502" });
    return original(d);
  });
  s.remove.mock.mockImplementation(async () => {
    throw new RepoError("unavailable", "storage.delete");
  });
  const { status, results } = await upload([["a.pdf", SAMPLE], ["b.pdf", SAMPLE]]);
  assert.equal(status, 201);
  assert.ok(results[1].id);
  const line = lines(log).find((l) => l.startsWith("[upload] PDF cleanup failed"))!;
  const event = JSON.parse(line.slice(line.indexOf("{"), line.lastIndexOf("}") + 1));
  assert.deepEqual([event.userId, event.category], [USER_A, "unavailable"]);
  assert.equal(event.documentId, s.put.mock.calls[0].arguments[1]);
  assert.ok(!lines(log).some((l) => l.includes("sk-live")));
});

test("Supabase: an ambiguous insert keeps the object; one that committed with a lost reply is processed", async (t) => {
  const s = supabase(t);
  logged(t);
  const original = repo.insertDocument.bind(repo);
  let n = 0;
  s.insert.mock.restore();
  t.mock.method(repo, "insertDocument", async (d: Doc) => {
    n++;
    if (n === 1) throw new Error(SECRET); // no SQLSTATE: may still commit
    if (n === 2) await original(d); // committed, reply lost
    throw new RepoError("unavailable", "insert_document");
  });
  const { status, results } = await upload([["a.pdf", SAMPLE], ["b.pdf", SAMPLE]]);
  assert.equal(status, 201);
  assert.equal(results[0].retry, true);
  assert.ok(results[1].id && !results[1].error);
  assert.equal(s.remove.mock.callCount(), 0, "never delete after an ambiguous insert");
  assert.equal(s.m.objects.size, 2);
  await runAfter();
  assert.deepEqual(args(s.get), [[USER_A, results[1].id]]);
});

test("Supabase: a poor scan is stored and scheduled for extraction like any other file", async (t) => {
  const s = supabase(t);
  const lowRes = buildPdf([DIGITAL_INVOICE, { scan: { dpi: 90 } }]);
  const { results } = await upload([["low.pdf", lowRes], ["a.pdf", SAMPLE]]);
  assert.ok(results[0].id);
  assert.equal(s.m.objects.size, 2);
  await runAfter();
  assert.deepEqual(args(s.get).toSorted(), results.map((r) => [USER_A, r.id]).toSorted());
});

test("local backend: a failed write removes only its own partial file", async (t) => {
  const other = randomUUID();
  savePdf(other, Buffer.from("%PDF other"));
  const id = randomUUID();
  const write = fs.writeFileSync;
  t.mock.method(fs, "writeFileSync", (p: fs.PathOrFileDescriptor, b: Buffer) => {
    write(p, b.subarray(0, 3)); // partial
    throw Object.assign(new Error(`ENOSPC ${SECRET}`), { code: "ENOSPC" });
  });
  const e = await localFiles.put(USER_A, id, SAMPLE).catch((x) => x);
  assert.ok(e instanceof RepoError && e.code === "unavailable" && !e.message.includes("sk-live"));
  assert.ok(!fs.existsSync(pdfPath(id)), "the partial file is gone");
  assert.deepEqual(fs.readFileSync(pdfPath(other)), Buffer.from("%PDF other"));
});

test("upload size limit: Supabase never exceeds the 20 MB bucket limit; JSON keeps its configured value", () => {
  assert.equal(STORAGE_MAX_MB, 20);
  assert.equal(uploadLimitMb("supabase", "50"), 20);
  assert.equal(uploadLimitMb("supabase", "abc"), 20);
  assert.equal(uploadLimitMb("supabase", undefined), 20);
  assert.equal(uploadLimitMb("supabase", "10"), 10);
  assert.equal(uploadLimitMb("json", "50"), 50);
  assert.equal(uploadLimitMb(undefined, "50"), 50);
  assert.equal(uploadLimitMb("json", undefined), 20);
  assert.equal(MAX_MB, 20); // tests/setup: JSON backend, MAX_UPLOAD_MB unset
});

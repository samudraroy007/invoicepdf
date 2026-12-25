// Phase 0 direct uploads: POST /api/uploads, POST /api/uploads/<id>/finalize and cleanup, against the real migration on
// PGlite (via tests/postgrest.ts, as service_role) and an in-memory Storage mock (tests/storage-mock.ts). No network,
// never the live project. PGlite has one connection, so "concurrent" means interleaved awaits: these prove the SQL's
// logic, privileges and idempotency, NOT row-lock or advisory-lock contention on real PostgreSQL.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { before, beforeEach, test, type TestContext } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { PGlite } from "@electric-sql/pglite";
import * as documentsRoute from "../app/api/documents/route.ts";
import * as intentRoute from "../app/api/uploads/route.ts";
import * as statementsRoute from "../app/api/statements/route.ts";
import * as finalizeRoute from "../app/api/uploads/[id]/finalize/route.ts";
import dispatch, { deps as dispatchDeps } from "../netlify/dispatch.ts";
import { direct } from "../lib/direct-upload.ts";
import { createSupabaseFiles, files } from "../lib/files.ts";
import { createJobQueue, jobs } from "../lib/jobs.ts";
import { repo } from "../lib/repo/index.ts";
import { createSupabaseRepo } from "../lib/repo/supabase.ts";
import { workspaceDb } from "../lib/owner.ts";
import plans from "../lib/razorpay-plans.json" with { type: "json" };
import { sendDirect, type Transport } from "../lib/upload-direct.ts";
import { maxPendingUploads, runUploadCleanup } from "../lib/uploads.ts";
import { asService, asUser, migrate } from "./pglite.ts";
import { pgrest } from "./postgrest.ts";
import { mockStorage } from "./storage-mock.ts";
import { signInAs, USER_A, USER_B } from "./supabase-server-stub.mjs";
import { buildPdf, DIGITAL_INVOICE } from "./synthetic-pdf.ts";

const SAMPLE = fs.readFileSync("samples/sample-invoice.pdf");
const db = new PGlite();
const m = mockStorage();
const client = () => pgrest(db);
// What direct.client hands the routes: the database client plus the mock Storage.
const sb = () => ({ ...client(), storage: m.client.storage }) as unknown as SupabaseClient;
Object.assign(repo, createSupabaseRepo(client));
jobs.queue = createJobQueue(client);
jobs.trigger = async () => 0;
Object.assign(files, createSupabaseFiles(m.client)); // finalize reads and removes through the mock bucket
direct.client = sb;

before(async () => {
  await migrate(db);
  await db.query("insert into auth.users (id) values ($1), ($2)", [USER_A, USER_B]);
});
beforeEach(async () => {
  await db.exec("delete from public.upload_intents; delete from public.usage_records; delete from public.documents;");
  m.objects.clear();
  m.calls.signed.length = 0;
  m.state.fail = undefined;
  delete process.env.MONTHLY_PAGE_LIMIT;
  delete process.env.QUEUE_MAX_PER_USER;
  delete process.env.UPLOAD_MAX_PENDING_PER_USER;
  signInAs(USER_A);
});

const post = (body: unknown) => intentRoute.POST(new Request("http://test.local/api/uploads", { method: "POST", body: JSON.stringify(body) }));
const fin = (id: string) => finalizeRoute.POST(new Request("http://test.local/x", { method: "POST" }), { params: Promise.resolve({ id }) });
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const ok = (name = "a.pdf", size = SAMPLE.length, sha256 = sha(SAMPLE)) => ({ fileName: name, size, type: "application/pdf", sha256 });

type Intent = { intentId: string; path: string; token: string; expiresAt: string };
async function intent(body: unknown = ok()) {
  const res = await post(body);
  assert.equal(res.status, 201, JSON.stringify(await res.clone().json()));
  return (await res.json()) as Intent;
}
const row = async (id: string) => (await db.query<{ state: string; storage_path: string; document_id: string; user_id: string; object_removed_at: Date | null }>("select * from public.upload_intents where id = $1", [id])).rows[0];
/** What the browser does: puts the bytes at the intent's path (the mock stands in for the signed URL's PUT). */
async function put(id: string, bytes: Buffer) {
  m.objects.set((await row(id)).storage_path, { bytes, contentType: "application/pdf" });
}
const count = async (sql: string, ...p: unknown[]) => (await db.query<{ n: number }>(`select count(*)::int as n from ${sql}`, p)).rows[0].n;
const age = (id: string, secs: number) => db.query("update public.upload_intents set expires_at = now() - make_interval(secs => $2), url_expires_at = now() - make_interval(secs => $2) where id = $1", [id, secs]);

// ---------- upload intent ----------

test("intent: signed-out requests are refused", async () => {
  signInAs(null);
  assert.equal((await post(ok())).status, 401);
  assert.equal((await fin(randomUUID())).status, 401);
  assert.equal(await count("public.upload_intents"), 0);
});

test("intent: bad MIME type, file name, size and body are refused before anything is stored", async () => {
  for (const body of [
    { ...ok(), type: "text/plain" }, { ...ok(), type: undefined }, ok("a.txt"), ok("a.pdf.exe"), ok("a\u0000.pdf"), ok(`${"x".repeat(260)}.pdf`),
    ok("a.pdf", 0), ok("a.pdf", -5), ok("a.pdf", 1.5), ok("a.pdf", 21 * 1024 * 1024), { ...ok(), size: "12" }, null, "text",
    { ...ok(), sha256: undefined }, { ...ok(), sha256: "abc" }, { ...ok(), sha256: sha(SAMPLE).toUpperCase() },
  ]) assert.equal((await post(body)).status, 400, JSON.stringify(body)?.slice(0, 60));
  assert.equal(await count("public.upload_intents"), 0);
  assert.equal(m.calls.signed.length, 0);
});

test("intent: the owner is the session user whatever the body says; the path is server-built, with a token for it alone", async () => {
  const res = await post({ ...ok(), userId: USER_B, storagePath: `${USER_B}/${randomUUID()}.pdf`, documentId: randomUUID() });
  assert.equal(res.status, 201);
  const body = await res.json();
  assert.deepEqual(Object.keys(body).sort(), ["expiresAt", "intentId", "path", "token", "uploadUrl"]);
  const r = await row(body.intentId);
  assert.equal(r.user_id, USER_A);
  assert.equal(r.storage_path, `${USER_A}/${r.document_id}.pdf`);
  assert.deepEqual(m.calls.signed, [r.storage_path], "the signed URL is for exactly that one path");
  assert.equal(body.path, r.storage_path, "the client gets back the path the database built, nothing it chose");
  assert.equal(body.token, "t0k3n");
  const url = new URL(body.uploadUrl); // for API key clients: a plain PUT, no SDK
  assert.ok(url.pathname.endsWith(`/object/upload/sign/documents/${r.storage_path}`) && url.searchParams.get("token") === body.token, "the link writes only that path");
  assert.ok(!JSON.stringify(body).match(/service|secret|sb_/i), "no credentials in the response");
  assert.ok(Date.parse(body.expiresAt) > Date.now());
});

test("intent: repeating the same file (double click, retry) returns the same intent", async () => {
  const [a, b] = await Promise.all([intent(), intent()]);
  assert.equal(a.intentId, b.intentId);
  assert.equal(await count("public.upload_intents"), 1);
  assert.notEqual((await intent(ok("other.pdf"))).intentId, a.intentId);
});

test("intent: a failed signed URL rejects the intent so it doesn't count as pending", async () => {
  m.state.fail = { status: 500, message: "boom https://x.invalid/secret" };
  const res = await post(ok());
  assert.equal(res.status, 503);
  assert.ok(!JSON.stringify(await res.json()).includes("secret"));
  assert.deepEqual((await db.query("select state from public.upload_intents")).rows, [{ state: "rejected" }]);
});

test("intent: the pending-upload limit is enforced atomically", async () => {
  process.env.UPLOAD_MAX_PENDING_PER_USER = "3";
  const results = await Promise.all(Array.from({ length: 6 }, (_, i) => post(ok(`f${i}.pdf`))));
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 201, 201, 429, 429, 429]);
  assert.equal(await count("public.upload_intents where state = 'pending'"), 3);
  signInAs(USER_B);
  assert.equal((await post(ok("b.pdf"))).status, 201, "another customer's limit is separate");
  assert.equal(maxPendingUploads({}), 100);
  assert.throws(() => maxPendingUploads({ UPLOAD_MAX_PENDING_PER_USER: "0" }), /UPLOAD_MAX_PENDING_PER_USER/);
});

test("intent: abandoned intents stop counting once past their deadline", async () => {
  process.env.UPLOAD_MAX_PENDING_PER_USER = "1";
  const a = await intent(ok("a.pdf"));
  assert.equal((await post(ok("b.pdf"))).status, 429);
  await age(a.intentId, 60);
  assert.equal((await post(ok("b.pdf"))).status, 201);
});

test("intent: the monthly page limit counts recorded usage, queued jobs and pending uploads, atomically", async () => {
  process.env.MONTHLY_PAGE_LIMIT = "5";
  await db.query("insert into public.usage_records (user_id, kind, pages, period_start) values ($1, 'invoice', 3, (date_trunc('month', now() at time zone 'utc'))::date)", [USER_A]);
  const results = await Promise.all(Array.from({ length: 5 }, (_, i) => post(ok(`f${i}.pdf`))));
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 201, 429, 429, 429], "5 - 3 used = room for 2 pending uploads (>= 1 page each)");
  assert.match((await results.find((r) => r.status === 429)!.json()).error, /monthly page limit/);
  // Last month's usage doesn't count.
  signInAs(USER_B);
  await db.query("insert into public.usage_records (user_id, kind, pages, period_start) values ($1, 'invoice', 99, (date_trunc('month', now() at time zone 'utc') - interval '1 month')::date)", [USER_B]);
  assert.equal((await post(ok())).status, 201);
});

test("storage: stored files and open upload links together are capped at 10 MB per monthly page, per customer", async () => {
  process.env.MONTHLY_PAGE_LIMIT = "2"; // 20 MB
  const MB = 1024 * 1024;
  await db.query("insert into public.documents (user_id, kind, file_name, storage_path, size_bytes, pages, status) values ($1::uuid, 'invoice', 'held.pdf', $1::text || '/held.pdf', $2, 1, 'on_hold')", [USER_A, 12 * MB]);
  const full = await post(ok("big.pdf", 9 * MB));
  assert.equal(full.status, 429);
  assert.match((await full.json()).error, /uploaded as much as your plan allows/);
  const a = await intent(ok("fits.pdf", 7 * MB));
  await db.query("update public.upload_intents set state = 'rejected' where id = $1", [a.intentId]);
  assert.equal((await post(ok("b.pdf", 2 * MB))).status, 429, "a refused upload's link can still write, so it still counts");
  // The same cap on uploads that pass through the server.
  const fd = new FormData();
  fd.append("files", new File([new Uint8Array(SAMPLE)], "s.pdf", { type: "application/pdf" }));
  await db.query("update public.documents set size_bytes = $1", [20 * MB]);
  const res = await documentsRoute.POST(new Request("http://test.local/api/documents", { method: "POST", body: fd }));
  assert.match((await res.json()).results[0].error, /uploaded as much as your plan allows/);
  assert.equal(m.objects.size, 0, "nothing was stored");
  signInAs(USER_B);
  assert.equal((await post(ok("b.pdf", 9 * MB))).status, 201, "another customer is unaffected");
  for (const who of [USER_A, null]) await assert.rejects(asUser(db, who, "select public.uploaded_bytes($1)", [USER_A]), /permission denied/);
});

test("storage: without a paid plan a customer is capped at 50 MB, whatever the page allowance allows", async () => {
  process.env.MONTHLY_PAGE_LIMIT = "20"; // 200 MB by pages
  await db.query("insert into public.documents (user_id, kind, file_name, storage_path, size_bytes, pages, status) values ($1::uuid, 'invoice', 'held.pdf', $1::text || '/held.pdf', $2, 1, 'on_hold')", [USER_A, 45 * 1024 * 1024]);
  assert.equal((await post(ok("big.pdf", 6 * 1024 * 1024))).status, 429);
  assert.equal((await post(ok("fits.pdf", 4 * 1024 * 1024))).status, 201);
});

test("database: browser roles can't read or write intents or run any of the functions", async () => {
  const a = await intent();
  for (const who of [USER_A, null]) {
    await assert.rejects(asUser(db, who, "select * from public.upload_intents"), /permission denied/);
    await assert.rejects(asUser(db, who, "insert into public.upload_intents (user_id, document_id, storage_path, file_name, declared_size, expires_at, url_expires_at) values ($1, $2, $3, 'a.pdf', 1, now(), now())", [USER_A, randomUUID(), `${USER_A}/x.pdf`]), /permission denied/);
    await assert.rejects(asUser(db, who, "select public.create_upload_intent($1, 'a.pdf', 1, repeat('a', 64), 600)", [USER_A]), /permission denied/);
    await assert.rejects(asUser(db, who, "select public.finalize_upload_intent($1, $2, 1, 1, 'queued', null)", [USER_A, a.intentId]), /permission denied/);
    await assert.rejects(asUser(db, who, "select public.reject_upload_intent($1, $2)", [USER_A, a.intentId]), /permission denied/);
    await assert.rejects(asUser(db, who, "select public.claim_upload_finalize($1, $2)", [USER_A, a.intentId]), /permission denied/);
    await assert.rejects(asUser(db, who, "select public.release_upload_finalize($1, $2)", [USER_A, a.intentId]), /permission denied/);
    await assert.rejects(asUser(db, who, "select public.claim_upload_cleanup()"), /permission denied/);
    await assert.rejects(asUser(db, who, "select public.complete_upload_cleanup('[]')"), /permission denied/);
  }
  // The table's own constraints: a path that isn't <user>/<document>.pdf can't be stored, even by the server role.
  await assert.rejects(asService(db, "insert into public.upload_intents (user_id, document_id, storage_path, file_name, declared_size, expires_at, url_expires_at) values ($1, $2, $3, 'a.pdf', 1, now(), now())", [USER_A, randomUUID(), `${USER_B}/${randomUUID()}.pdf`]), /check constraint/);
});

// ---------- finalize ----------

test("finalize: the happy path creates one document and one durable job", async () => {
  const i = await intent();
  await put(i.intentId, SAMPLE);
  const res = await fin(i.intentId);
  assert.equal(res.status, 201);
  const body = await res.json();
  assert.equal(body.fileName, "a.pdf");
  const r = await row(i.intentId);
  assert.equal(r.state, "finalized");
  assert.equal(body.id, r.document_id);
  const doc = (await repo.getDocument(USER_A, body.id))!;
  assert.deepEqual([doc.userId, doc.fileName, doc.size, doc.status], [USER_A, "a.pdf", SAMPLE.length, "queued"]);
  assert.ok(doc.pages >= 1);
  assert.equal((await db.query<{ storage_path: string }>("select storage_path from public.documents where id = $1", [body.id])).rows[0].storage_path, r.storage_path, "the document reads the object the browser wrote");
  assert.deepEqual((await db.query("select status, kind, user_id from public.extraction_jobs where document_id = $1", [body.id])).rows, [{ status: "queued", kind: "invoice", user_id: USER_A }]);
});

test("finalize: repeating it is idempotent: one document, one job", async () => {
  const i = await intent();
  await put(i.intentId, SAMPLE);
  assert.equal((await fin(i.intentId)).status, 201);
  assert.equal((await fin(i.intentId)).status, 200);
  assert.equal((await fin(i.intentId)).status, 200);
  assert.equal(await count("public.documents"), 1);
  assert.equal(await count("public.extraction_jobs"), 1);
});

test("finalize: simultaneous requests inspect the PDF once; the others are told to retry and create nothing", async (t) => {
  const i = await intent();
  await put(i.intentId, SAMPLE);
  const get = t.mock.method(files, "get", files.get);
  const rs = await Promise.all([fin(i.intentId), fin(i.intentId), fin(i.intentId)]);
  assert.deepEqual(rs.map((r) => r.status).sort(), [201, 409, 409]);
  assert.equal(get.mock.callCount(), 1, "one download and inspection");
  assert.equal((await rs.find((r) => r.status === 409)!.json()).retry, true);
  assert.equal(await count("public.documents"), 1);
  assert.equal(await count("public.extraction_jobs"), 1);
  assert.equal((await fin(i.intentId)).status, 200, "afterwards a repeat just reads the result");
});

test("finalize: a live lease blocks, an expired one (crashed holder) doesn't, and a transient failure gives it back", async () => {
  const i = await intent();
  const lease = (sql: string) => db.query(`update public.upload_intents set finalize_claimed_until = ${sql} where id = $1`, [i.intentId]);
  await lease("now() + interval '1 minute'");
  assert.equal((await fin(i.intentId)).status, 409, "another request is checking");
  await lease("now() - interval '1 second'");
  assert.equal((await fin(i.intentId)).status, 409, "lease taken over; the object isn't there yet");
  assert.equal((await db.query<{ finalize_claimed_until: Date | null }>("select finalize_claimed_until from public.upload_intents where id = $1", [i.intentId])).rows[0].finalize_claimed_until, null, "released after the retryable failure");
  await put(i.intentId, SAMPLE);
  assert.equal((await fin(i.intentId)).status, 201, "the immediate retry isn't kept waiting");
});

test("finalize: a rejected or expired intent can't be claimed; the lease never decides the file", async () => {
  const i = await intent(ok("a.pdf", 10));
  await put(i.intentId, SAMPLE);
  assert.equal((await fin(i.intentId)).status, 422);
  await db.query("update public.upload_intents set finalize_claimed_until = null where id = $1", [i.intentId]);
  const claim = async (id: string) => (await asService<{ r: { outcome: string } }>(db, "select public.claim_upload_finalize($1, $2) as r", [USER_A, id])).rows[0].r.outcome;
  assert.equal(await claim(i.intentId), "not_pending");
  assert.equal(await claim(randomUUID()), "not_found");
  await assert.rejects(asService(db, "select public.claim_upload_finalize($1, $2, 1)", [USER_A, i.intentId]), /invalid arguments/);
  const j = await intent(ok("b.pdf"));
  assert.equal(await claim(j.intentId), "claimed");
  assert.equal(await claim(j.intentId), "busy");
  await db.query("update public.upload_intents set expires_at = now() - interval '1 second' where id = $1", [j.intentId]);
  assert.equal(await claim(j.intentId), "expired");
});

test("finalize: a failed enqueue leaves the document for Reprocess; repeating finalize makes no second document or job", async (t) => {
  const i = await intent();
  await put(i.intentId, SAMPLE);
  const queue = jobs.queue!;
  t.mock.method(queue, "enqueue", async () => { throw new Error("network"); });
  const first = (await (await fin(i.intentId)).json()) as { id: string };
  assert.equal((await repo.getDocument(USER_A, first.id))!.status, "failed", "marked for Reprocess, as with the old upload");
  assert.equal(await count("public.extraction_jobs"), 0);
  t.mock.restoreAll();
  assert.equal((await fin(i.intentId)).status, 200);
  assert.equal(await count("public.documents"), 1);
  assert.equal(await count("public.extraction_jobs"), 0, "the failed document is for Reprocess, not a second automatic job");
});

test("finalize: a finalize whose enqueue never happened (crash) is completed by the next finalize, once", async () => {
  const i = await intent();
  await put(i.intentId, SAMPLE);
  const id = (await row(i.intentId)).document_id;
  await asService(db, "select public.finalize_upload_intent($1, $2, $3, 1, 'queued', null)", [USER_A, i.intentId, SAMPLE.length]); // committed, then the server died
  assert.equal(await count("public.extraction_jobs"), 0);
  assert.equal((await fin(i.intentId)).status, 200);
  assert.equal((await fin(i.intentId)).status, 200);
  assert.deepEqual((await db.query("select document_id from public.extraction_jobs")).rows, [{ document_id: id }]);
});

test("finalize: enqueue AND the failed-marking both fail: the document stays queued and the retry enqueues it once", async (t) => {
  const i = await intent();
  await put(i.intentId, SAMPLE);
  t.mock.method(jobs.queue!, "enqueue", async () => { throw new Error("db down"); });
  t.mock.method(repo, "updateDocumentsIn", async () => { throw new Error("db down"); });
  const first = (await (await fin(i.intentId)).json()) as { id: string };
  assert.equal((await repo.getDocument(USER_A, first.id))!.status, "queued", "finalized, no job yet");
  assert.equal(await count("public.extraction_jobs"), 0);
  t.mock.restoreAll();
  assert.equal((await fin(i.intentId)).status, 200);
  assert.equal((await fin(i.intentId)).status, 200);
  assert.equal(await count("public.documents"), 1);
  assert.equal(await count("public.extraction_jobs"), 1);
});

test("finalize: a failed document is recovered by Reprocess with exactly one job", async (t) => {
  const i = await intent();
  await put(i.intentId, SAMPLE);
  t.mock.method(jobs.queue!, "enqueue", async () => { throw new Error("network"); });
  const { id } = await (await fin(i.intentId)).json();
  t.mock.restoreAll();
  await fin(i.intentId);
  assert.equal(await count("public.extraction_jobs"), 0);
  const res = await (await import("../app/api/documents/[id]/route.ts")).PATCH(new Request("http://t/x", { method: "PATCH", body: JSON.stringify({ action: "reprocess" }) }), { params: Promise.resolve({ id }) });
  assert.equal(res.status, 200);
  assert.equal(await count("public.extraction_jobs"), 1);
});

test("finalize: a file with quality warnings is held and no job is created", async () => {
  const low = buildPdf([DIGITAL_INVOICE, { scan: { dpi: 90 } }]);
  const i = await intent(ok("low.pdf", low.length, sha(low)));
  await put(i.intentId, low);
  const res = await fin(i.intentId);
  const body = await res.json();
  assert.equal(res.status, 201);
  assert.ok(body.hold?.title && body.hold.reasons.length);
  assert.equal((await repo.getDocument(USER_A, body.id))!.status, "on_hold");
  assert.equal(await count("public.extraction_jobs"), 0);
  assert.deepEqual((await (await fin(i.intentId)).json()).hold, body.hold, "a repeat gives the same answer");
});

test("finalize: a missing object is a retryable 409 and the intent stays usable", async () => {
  const i = await intent();
  const res = await fin(i.intentId);
  assert.equal(res.status, 409);
  assert.equal((await res.json()).retry, true);
  assert.equal((await row(i.intentId)).state, "pending");
  await put(i.intentId, SAMPLE);
  assert.equal((await fin(i.intentId)).status, 201);
});

test("finalize: an object whose real size differs from the announced size is rejected and removed", async () => {
  const i = await intent(ok("a.pdf", 1000));
  await put(i.intentId, SAMPLE);
  const path = (await row(i.intentId)).storage_path;
  const res = await fin(i.intentId);
  assert.equal(res.status, 422);
  assert.equal((await row(i.intentId)).state, "rejected");
  assert.equal(m.objects.has(path), false);
  assert.equal(await count("public.documents"), 0);
  assert.equal((await fin(i.intentId)).status, 422, "can't be finalized afterwards");
});

test("finalize: a file that only claims to be a PDF is rejected", async () => {
  const fake = Buffer.from("MZ this is not a pdf at all".repeat(20));
  const i = await intent(ok("evil.pdf", fake.length, sha(fake)));
  await put(i.intentId, fake);
  const res = await fin(i.intentId);
  assert.equal(res.status, 422);
  assert.match((await res.json()).error, /Not a PDF/);
  assert.equal(await count("public.documents"), 0);
  const corrupt = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(300, 65)]);
  const j = await intent(ok("corrupt.pdf", corrupt.length, sha(corrupt)));
  await put(j.intentId, corrupt);
  assert.match((await (await fin(j.intentId)).json()).error, /corrupt or unreadable/);
});

test("finalize: another customer's intent is indistinguishable from an unknown one", async () => {
  const i = await intent();
  await put(i.intentId, SAMPLE);
  signInAs(USER_B);
  assert.equal((await fin(i.intentId)).status, 404);
  assert.equal((await fin(randomUUID())).status, 404);
  assert.equal((await fin("not-an-id")).status, 404);
  assert.equal((await row(i.intentId)).state, "pending");
  assert.equal(await count("public.documents"), 0);
  signInAs(USER_A);
  assert.equal((await fin(i.intentId)).status, 201);
});

test("finalize: an expired intent is refused, even if the object arrived", async () => {
  const i = await intent();
  await put(i.intentId, SAMPLE);
  await db.query("update public.upload_intents set expires_at = now() - interval '1 second' where id = $1", [i.intentId]);
  assert.equal((await fin(i.intentId)).status, 410);
  assert.equal(await count("public.documents"), 0);
});

test("finalize: the database refuses what the route would never send (size, status, pages, expiry)", async () => {
  const i = await intent();
  const call = async (args: string) => (await asService<{ r: { outcome: string } }>(db, `select public.finalize_upload_intent(${args}) as r`)).rows[0].r.outcome;
  assert.equal(await call(`'${USER_A}', '${i.intentId}', ${SAMPLE.length + 1}, 1, 'queued', null`), "size_mismatch");
  assert.equal(await call(`'${USER_A}', '${i.intentId}', ${SAMPLE.length}, 0, 'queued', null`), "invalid");
  assert.equal(await call(`'${USER_A}', '${i.intentId}', ${SAMPLE.length}, 1, 'ready', null`), "invalid");
  assert.equal(await call(`'${USER_B}', '${i.intentId}', ${SAMPLE.length}, 1, 'queued', null`), "not_found");
  assert.equal(await count("public.documents"), 0);
});

test("finalize: DATA_STORE=json keeps the old multipart upload (the direct routes stay off)", async () => {
  direct.client = null;
  try {
    assert.equal((await post(ok())).status, 404);
    assert.equal((await fin(randomUUID())).status, 404);
  } finally {
    direct.client = sb;
  }
});

// ---------- browser: the SDK's uploadToSignedUrl between intent and finalize ----------
// sendDirect (lib/upload-direct.ts) with the real supabase-js uploadToSignedUrl and the real routes; only the transport
// under the SDK is a stand-in for Storage's signed-upload endpoint. CORS can only be proven in a real browser.

type Sent = { method: string; url: URL; headers: Headers; body: FormData };
const pdfFile = (name = "a.pdf") => new File([new Uint8Array(SAMPLE)], name, { type: "application/pdf" });
const storageError = (status: number, statusCode: string, error: string) => Response.json({ statusCode, error, message: `${error} (secret detail)` }, { status });

/** Storage's /object/upload/sign endpoint as the SDK reaches it: checks the token, refuses to overwrite (no upsert). */
function storageEndpoint(reply?: (s: Sent) => Response | undefined, duplicate = () => storageError(400, "409", "Duplicate")) {
  const sent: Sent[] = [];
  const transport: Transport = (onProgress) => async (input, init = {}) => {
    const s: Sent = { method: init.method ?? "GET", url: new URL(String(input)), headers: new Headers(init.headers), body: init.body as FormData };
    sent.push(s);
    const r = reply?.(s);
    if (r) return r;
    const path = decodeURIComponent(s.url.pathname.replace("/storage/v1/object/upload/sign/documents/", ""));
    if (s.url.searchParams.get("token") !== "t0k3n") return storageError(400, "403", "Unauthorized");
    if (m.objects.has(path)) return duplicate();
    onProgress(50);
    const file = s.body.get("") as Blob;
    m.objects.set(path, { bytes: Buffer.from(await file.arrayBuffer()), contentType: file.type });
    onProgress(100);
    return Response.json({ Key: `documents/${path}` });
  };
  return { sent, transport };
}

/** The browser's calls to the app reach the real route handlers; `lose` drops that many finalize requests (before the
 *  server sees them) and `afterCommit` that many finalize replies (the server already finished). */
function appFetch(t: TestContext, lose = { finalize: 0, afterCommit: 0 }) {
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    calls.push(String(input));
    if (input === "/api/uploads") return intentRoute.POST(new Request("http://test.local/api/uploads", init));
    const id = String(input).match(/^\/api\/uploads\/([^/]+)\/finalize$/)?.[1];
    if (!id) throw new Error(`unexpected fetch ${input}`);
    if (lose.finalize-- > 0) throw new TypeError("network");
    const res = await fin(id);
    if (lose.afterCommit-- > 0) throw new TypeError("network");
    return res;
  });
  return calls;
}
const browserSend = (list: File[], transport: Transport, progress: number[] = [], cancelled = { current: false }) =>
  sendDirect(list, { url: "https://test.supabase.invalid", key: "sb_publishable_test" }, (p) => progress.push(p), { current: null }, cancelled, transport);

test("browser: the SDK sends the PDF to the server's path with its token, and finalize gets that intent", async (t) => {
  const calls = appFetch(t);
  const { sent, transport } = storageEndpoint();
  const progress: number[] = [];
  const [result] = await browserSend([pdfFile()], transport, progress);
  assert.ok(result.id, JSON.stringify(result));
  const [r] = (await db.query<{ id: string; storage_path: string; state: string }>("select id, storage_path, state from public.upload_intents")).rows;
  assert.equal(r.state, "finalized");
  assert.deepEqual(calls, ["/api/uploads", `/api/uploads/${r.id}/finalize`], "finalize is called for the intent the server issued");
  assert.equal(sent.length, 1);
  const s = sent[0];
  assert.equal(s.method, "PUT");
  assert.equal(`${s.url.origin}${s.url.pathname}`, `https://test.supabase.invalid/storage/v1/object/upload/sign/documents/${r.storage_path}`);
  assert.equal(s.url.searchParams.get("token"), "t0k3n");
  assert.equal(s.headers.get("apikey"), "sb_publishable_test", "only the publishable key");
  assert.equal(s.headers.get("x-upsert"), "false", "never overwrites");
  assert.ok(![...s.headers.values()].some((v) => /sb_secret|service_role/.test(v)));
  const blob = s.body.get("") as Blob;
  assert.deepEqual([blob.type, blob.size], ["application/pdf", SAMPLE.length], "multipart part typed for the bucket's MIME rule");
  assert.deepEqual(m.objects.get(r.storage_path)!.bytes, SAMPLE);
  assert.deepEqual(progress, [50, 100, 100], "real progress from the transport");
});

const DUPLICATES: [string, () => Response][] = [["HTTP 400 with code 409", () => storageError(400, "409", "Duplicate")], ["HTTP 409", () => storageError(409, "409", "Duplicate")]];
for (const [label, duplicate] of DUPLICATES) {
  test(`browser: a retry after a lost finalize reply reuses the intent; Storage's duplicate (${label}) is finalized as is, once`, async (t) => {
    const calls = appFetch(t, { finalize: 1, afterCommit: 0 });
    const { sent, transport } = storageEndpoint(undefined, duplicate);
    const [first] = await browserSend([pdfFile()], transport);
    assert.deepEqual([first.id, first.retry], [undefined, true]);
    const [second] = await browserSend([pdfFile()], transport);
    assert.ok(second.id, JSON.stringify(second));
    assert.equal(sent.length, 2, "the retry did try to upload");
    assert.equal(await count("public.upload_intents"), 1, "same intent, same path");
    assert.equal(new Set(calls.filter((c) => c.endsWith("/finalize"))).size, 1);
    assert.equal(await count("public.documents"), 1);
    assert.equal(await count("public.extraction_jobs"), 1);
  });
}

// ---------- content identity: the same name and size is not the same file ----------

/** A different, still valid PDF of exactly SAMPLE's size (the newline after %%EOF becomes a space). */
const OTHER = Buffer.concat([SAMPLE.subarray(0, -1), Buffer.from(" ")]);
const otherFile = (name = "a.pdf") => new File([new Uint8Array(OTHER)], name, { type: "application/pdf" });
const docBytes = async (id: string) => m.objects.get((await db.query<{ storage_path: string }>("select storage_path from public.documents where id = $1", [id])).rows[0].storage_path)!.bytes;
/** Storage stores the object, then the reply is lost `n` times (the browser can't tell it succeeded). */
const replyLost = (inner: Transport, n = 1): Transport => (p, ref) => {
  const f = inner(p, ref);
  return async (input, init) => {
    const r = await f(input, init);
    if (n-- > 0) throw new TypeError("network");
    return r;
  };
};

test("identity: same name and size but different contents never share an intent", async () => {
  assert.equal(OTHER.length, SAMPLE.length);
  assert.notEqual(sha(OTHER), sha(SAMPLE));
  const a = await intent(ok("a.pdf", SAMPLE.length, sha(SAMPLE)));
  const b = await intent(ok("a.pdf", OTHER.length, sha(OTHER)));
  assert.notEqual(a.intentId, b.intentId);
  assert.notEqual(a.path, b.path);
  assert.equal((await intent(ok("a.pdf", SAMPLE.length, sha(SAMPLE)))).intentId, a.intentId, "the same file still reuses its intent");
});

test("identity: after a lost finalize reply, a different file with the same name and size is finalized as itself", async (t) => {
  appFetch(t, { finalize: 1, afterCommit: 0 });
  const { sent, transport } = storageEndpoint();
  const [first] = await browserSend([pdfFile()], transport);
  assert.equal(first.retry, true);
  const [second] = await browserSend([otherFile()], transport);
  assert.ok(second.id, JSON.stringify(second));
  assert.equal(sent.length, 2);
  assert.equal(await count("public.upload_intents"), 2, "its own intent and path, so no 409");
  assert.deepEqual(await docBytes(second.id!), OTHER, "the document holds the file chosen second, not the first one's bytes");
  assert.equal(await count("public.documents"), 1);
  assert.equal(await count("public.extraction_jobs"), 1);
});

test("identity: the same file recovers after an upload interrupted before or after Storage stored it", async (t) => {
  appFetch(t);
  let drops = 1;
  const dropped = storageEndpoint(() => {
    if (drops-- > 0) throw new TypeError("network"); // connection lost before anything was stored
    return undefined;
  });
  const [a1] = await browserSend([pdfFile("a.pdf")], dropped.transport);
  assert.equal(a1.retry, true);
  const [a2] = await browserSend([pdfFile("a.pdf")], dropped.transport);
  assert.ok(a2.id, JSON.stringify(a2));

  const stored = storageEndpoint();
  const lossy = replyLost(stored.transport); // stored, but the browser never heard
  const [b1] = await browserSend([pdfFile("b.pdf")], lossy);
  assert.equal(b1.retry, true);
  const [b2] = await browserSend([pdfFile("b.pdf")], lossy);
  assert.ok(b2.id, JSON.stringify(b2));
  assert.equal(stored.sent.length, 2, "the retry got Storage's duplicate and finalize verified the stored bytes");
  assert.deepEqual(await docBytes(b2.id!), SAMPLE);

  assert.equal(await count("public.upload_intents"), 2, "each file kept its own intent across its retry");
  assert.equal(await count("public.documents"), 2);
  assert.equal(await count("public.extraction_jobs"), 2);
});

test("identity: a duplicate (409) over an object that isn't this exact file is never finalized", async (t) => {
  const i = await intent(); // the intent this file's name, size and hash map to...
  await put(i.intentId, OTHER); // ...already holds other bytes of the same size
  const path = (await row(i.intentId)).storage_path;
  const calls = appFetch(t);
  const { sent, transport } = storageEndpoint(undefined, () => storageError(409, "409", "Duplicate"));
  const [r] = await browserSend([pdfFile()], transport);
  assert.equal(sent.length, 1);
  assert.match(r.error!, /didn't match/);
  assert.equal(r.retry, false);
  assert.ok(calls.includes(`/api/uploads/${i.intentId}/finalize`), "finalize ran and refused it");
  assert.equal(await count("public.documents"), 0);
  assert.equal(await count("public.extraction_jobs"), 0);
  assert.equal((await row(i.intentId)).state, "rejected");
  assert.equal(m.objects.has(path), false, "the wrong object is removed");
  const [retried] = await browserSend([pdfFile()], storageEndpoint().transport);
  assert.ok(retried.id, JSON.stringify(retried));
  assert.deepEqual(await docBytes(retried.id!), SAMPLE, "choosing the file again gets a fresh intent and its own bytes");
});

test("identity: an intent with no recorded hash (made before the migration) is never finalized", async () => {
  const i = await intent();
  await put(i.intentId, SAMPLE);
  await db.query("update public.upload_intents set content_sha256 = null where id = $1", [i.intentId]);
  assert.equal((await fin(i.intentId)).status, 422);
  assert.equal(await count("public.documents"), 0);
  assert.notEqual((await intent()).intentId, i.intentId, "and it is never reused");
});

test("identity: concurrent retries of the same file make one intent, one document and one job", async (t) => {
  appFetch(t);
  const { transport } = storageEndpoint();
  const first = (await Promise.all(Array.from({ length: 4 }, () => browserSend([pdfFile()], transport)))).flat();
  assert.ok(first.some((r) => r.id), JSON.stringify(first));
  for (const r of first.filter((x) => !x.id)) assert.equal(r.retry, true, r.error); // "being checked, try again"
  const again = (await Promise.all(first.filter((r) => !r.id).map(() => browserSend([pdfFile()], transport)))).flat();
  assert.ok(again.every((r) => r.id), JSON.stringify(again));
  assert.equal(new Set([...first, ...again].filter((r) => r.id).map((r) => r.id)).size, 1, "every attempt got the same document");
  assert.equal(await count("public.upload_intents"), 1);
  assert.equal(await count("public.documents"), 1);
  assert.equal(await count("public.extraction_jobs"), 1);
});

test("identity: a retry after the finalize reply was lost AFTER the server committed returns the same document", async (t) => {
  appFetch(t, { finalize: 0, afterCommit: 1 });
  const { sent, transport } = storageEndpoint();
  const [first] = await browserSend([pdfFile()], transport);
  assert.equal(first.retry, true, "the browser never heard it worked");
  const get = t.mock.method(files, "get", files.get);
  const [second] = await browserSend([pdfFile()], transport);
  assert.ok(second.id, JSON.stringify(second));
  assert.equal(sent.length, 1, "the retry was told it is finalized and uploaded nothing");
  assert.equal(get.mock.callCount(), 0, "already verified: not downloaded or hashed again");
  const res = await post(ok());
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual([body.finalized, body.token, body.path], [true, undefined, undefined], "no upload URL for a finalized file");
  assert.equal(m.calls.signed.length, 1, "only the first attempt got a signed URL");
  assert.equal(await count("public.upload_intents"), 1);
  assert.equal(await count("public.documents"), 1);
  assert.equal(await count("public.extraction_jobs"), 1);
  signInAs(USER_B);
  assert.equal((await post(ok())).status, 201, "another customer's identical file is never matched");
});

test("identity: once that document is deleted, the same file uploads as a new document", async (t) => {
  appFetch(t);
  const { transport } = storageEndpoint();
  const [first] = await browserSend([pdfFile()], transport);
  assert.ok(first.id);
  await db.exec("delete from public.extraction_jobs; delete from public.documents");
  const [again] = await browserSend([pdfFile()], transport);
  assert.ok(again.id, JSON.stringify(again));
  assert.notEqual(again.id, first.id);
  assert.equal(await count("public.upload_intents"), 2);
});

test("browser: an expired signed URL is a retryable failure without finalize; retrying past the intent's life gets a new one", async (t) => {
  const calls = appFetch(t);
  const expired = storageEndpoint(() => storageError(400, "400", "InvalidJWT"));
  const [failed] = await browserSend([pdfFile()], expired.transport);
  assert.match(failed.error!, /expired/);
  assert.equal(failed.retry, true);
  assert.ok(!calls.some((c) => c.endsWith("/finalize")));
  const [old] = (await db.query<{ id: string }>("select id from public.upload_intents")).rows;
  await age(old.id, 60);
  const [retried] = await browserSend([pdfFile()], storageEndpoint().transport);
  assert.ok(retried.id, JSON.stringify(retried));
  assert.notEqual(calls.at(-1), `/api/uploads/${old.id}/finalize`, "finalized the fresh intent, not the expired one");
  assert.equal((await row(old.id)).state, "pending", "the dead intent is left for cleanup");
});

test("browser: network or CORS failures, Storage outages and refusals get safe messages; the token is never logged", async (t) => {
  appFetch(t);
  const logs: unknown[] = [];
  for (const level of ["log", "warn", "error", "info"] as const) t.mock.method(console, level, (...a: unknown[]) => void logs.push(...a));
  const cases: [() => Response, RegExp, boolean][] = [
    [() => { throw new TypeError("Failed to fetch"); }, /Couldn't reach file storage/, true],
    [() => storageError(503, "503", "ServiceUnavailable"), /temporarily unavailable/, true],
    [() => storageError(413, "413", "Payload too large"), /too large/, false],
    [() => storageError(400, "415", "invalid_mime_type"), /only PDF/, false],
  ];
  for (const [reply, message, retry] of cases) {
    const [r] = await browserSend([pdfFile()], storageEndpoint(reply).transport);
    assert.match(r.error!, message);
    assert.equal(r.retry, retry, String(message));
    assert.ok(!JSON.stringify(r).match(/t0k3n|secret|supabase\.invalid/), "nothing sensitive reaches the user");
  }
  const logged = logs.map((l) => (l instanceof Error ? `${l.message} ${l.stack}` : typeof l === "string" ? l : JSON.stringify(l))).join("\n");
  assert.ok(!/t0k3n|token=|secret|supabase\.invalid/.test(logged), logged);
  assert.equal(await count("public.documents"), 0);
});

test("browser: cancelling stops the file in flight and the ones after it, without finalizing", async (t) => {
  const calls = appFetch(t);
  const cancelled = { current: false };
  const { transport } = storageEndpoint(() => {
    cancelled.current = true;
    throw new DOMException("aborted", "AbortError");
  });
  const results = await browserSend([pdfFile("a.pdf"), pdfFile("b.pdf")], transport, [], cancelled);
  assert.deepEqual(results.map((r) => r.error), ["Upload cancelled.", "Upload cancelled."]);
  assert.ok(!calls.some((c) => c.endsWith("/finalize")));
});

// ---------- cleanup ----------

const exists = (id: string, path: string) => (m.objects.has(path) ? id : null);

test("cleanup: removes only abandoned intents' objects, once their signed URL is dead plus the grace", async () => {
  const abandoned = await intent(ok("a.pdf"));
  const fresh = await intent(ok("b.pdf"));
  const justPast = await intent(ok("c.pdf")); // past its deadline but its URL may still accept a PUT
  const done = await intent(ok("d.pdf"));
  for (const x of [abandoned, fresh, justPast, done]) await put(x.intentId, SAMPLE);
  assert.equal((await fin(done.intentId)).status, 201);
  await age(abandoned.intentId, 3 * 3600);
  await age(done.intentId, 3 * 3600); // finalized long ago: its object is the document's PDF
  await db.query("update public.upload_intents set expires_at = now() - interval '1 minute', url_expires_at = now() + interval '1 hour' where id = $1", [justPast.intentId]);
  const paths = Object.fromEntries(await Promise.all([abandoned, fresh, justPast, done].map(async (x) => [x.intentId, (await row(x.intentId)).storage_path])));

  assert.equal(await runUploadCleanup(sb()), 1);
  assert.equal(m.objects.has(paths[abandoned.intentId]), false);
  for (const x of [fresh, justPast, done]) assert.ok(m.objects.has(paths[x.intentId]), "kept");
  assert.equal((await row(abandoned.intentId)).state, "expired");
  assert.ok((await row(abandoned.intentId)).object_removed_at);
  assert.equal((await row(done.intentId)).state, "finalized");
  assert.equal((await repo.getDocument(USER_A, (await row(done.intentId)).document_id))!.status, "queued");

  assert.equal(await runUploadCleanup(sb()), 0, "repeating is safe");
  await age(justPast.intentId, 3 * 3600);
  assert.equal(await runUploadCleanup(sb()), 1);
  assert.equal(m.objects.has(paths[justPast.intentId]), false);
  assert.deepEqual([exists("fresh", paths[fresh.intentId]), exists("done", paths[done.intentId])], ["fresh", "done"]);
});

test("cleanup: a rejected intent's object goes, a failed delete is retried, and nothing outside an intent's path is touched", async () => {
  const bad = await intent(ok("a.pdf", 10));
  await put(bad.intentId, SAMPLE);
  assert.equal((await fin(bad.intentId)).status, 422);
  const path = (await row(bad.intentId)).storage_path;
  m.objects.set(path, { bytes: SAMPLE }); // e.g. the browser's PUT landed again after rejection, with the URL still alive
  const other = `${USER_B}/${randomUUID()}.pdf`;
  m.objects.set(other, { bytes: SAMPLE }); // another customer's object that has no intent
  await age(bad.intentId, 3 * 3600);

  m.state.fail = { status: 500, message: "down" };
  assert.equal(await runUploadCleanup(sb()), 0);
  assert.equal((await row(bad.intentId)).object_removed_at, null, "not recorded as removed");
  assert.equal(await runUploadCleanup(sb()), 1);
  assert.equal(m.objects.has(path), false);
  assert.ok(m.objects.has(other));
});

test("cleanup: an intent whose path already belongs to a document is never claimed", async () => {
  const i = await intent();
  await put(i.intentId, SAMPLE);
  assert.equal((await fin(i.intentId)).status, 201);
  // Defensive: even if an intent row were wrongly not 'finalized', the document owning the path protects the object.
  await db.query("update public.upload_intents set state = 'pending', finalized_at = null where id = $1", [i.intentId]);
  await age(i.intentId, 3 * 3600);
  assert.equal(await runUploadCleanup(sb()), 0);
  assert.ok(m.objects.has((await row(i.intentId)).storage_path));
});

test("cleanup: the claim needs a real grace period and bounded batches", async () => {
  await assert.rejects(asService(db, "select public.claim_upload_cleanup(10, 0)"), /invalid arguments/);
  await assert.rejects(asService(db, "select public.claim_upload_cleanup(0, 900)"), /invalid arguments/);
});

test("cleanup: the scheduled dispatcher runs it and a cleanup failure never fails dispatching", async (t) => {
  t.mock.method(dispatchDeps, "load", async () => ({ stats: async () => ({ active: 0, due: 0 }) }));
  process.env.NEXT_PUBLIC_SITE_URL = "https://site.example";
  process.env.DATA_STORE = "supabase";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "sb_secret_test";
  process.env.EXTRACTION_WORKER_SECRET = "x".repeat(40);
  const cleanup = t.mock.method(dispatchDeps, "cleanup", async () => 2);
  assert.equal((await dispatch()).status, 200);
  assert.equal(cleanup.mock.callCount(), 1);
  t.mock.method(dispatchDeps, "cleanup", async () => { throw new Error("boom"); });
  assert.equal((await dispatch()).status, 200);
});

test("statement upload: the PDF goes through Storage, becomes a statement, and the temporary copy is removed", async (t) => {
  await db.query("insert into public.subscriptions (user_id, provider_subscription_id, provider_plan_id, plan, status, monthly_page_limit, current_period_end) values ($1, 'sub_bank', $2, 'pro', 'active', 350, now() + interval '9 days')", [USER_A, plans.test["pro-bank-t1-usd-month"]]);
  workspaceDb.client = sb;
  process.env.DATA_STORE = "supabase"; // billing, where the add-on lives, exists only there
  t.after(() => delete process.env.DATA_STORE);
  const { intentId } = await intent();
  await put(intentId, SAMPLE);
  const send = () => statementsRoute.POST(new Request("http://test.local/api/statements", { method: "POST", body: JSON.stringify({ intentId }), headers: { "Content-Type": "application/json" } }));
  const res = await send();
  assert.equal(res.status, 201, JSON.stringify(await res.clone().json()));
  const { id } = await res.json();
  assert.deepEqual((await db.query("select kind from public.documents")).rows, [{ kind: "bank_statement" }]);
  assert.deepEqual([...m.objects.keys()], [`${USER_A}/${id}.pdf`]);
  assert.equal((await row(intentId)).state, "rejected");
  assert.equal((await send()).status, 409, "a repeat makes no second statement");
  await db.exec("delete from public.subscriptions");
  assert.equal((await send()).status, 403, "no add-on, no statement");
});

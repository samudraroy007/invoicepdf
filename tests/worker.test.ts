// Durable extraction (Phase B): the real queue RPCs, save_document_state and the Supabase repository on PGlite with
// every migration applied, through tests/postgrest.ts (service_role). PDFs are on the local test folder; extraction
// is the real heuristic extractor, with provider/storage failures injected at files.get. No network.
// PGlite has one connection, so statements never truly overlap: "concurrent" here means interleaved awaits. These
// tests prove the SQL's logic, fencing, privileges and rollback, NOT lock ordering, SKIP LOCKED contention or deadlock
// freedom: those need multi-connection tests on a real PostgreSQL, which have not been run.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { before, beforeEach, test, type TestContext } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import * as docsRoute from "../app/api/documents/route.ts";
import * as docRoute from "../app/api/documents/[id]/route.ts";
import * as workerRoute from "../app/internal/worker/route.ts";
import { savePdf } from "../lib/db.ts";
import { files } from "../lib/files.ts";
import { createJobQueue, jobs, startExtraction, type JobQueue } from "../lib/jobs.ts";
import { extractAndSave } from "../lib/pipeline.ts";
import { RepoError } from "../lib/repo/errors.ts";
import { repo, type Lease } from "../lib/repo/index.ts";
import { docToRows } from "../lib/repo/mappers.ts";
import { createSupabaseRepo } from "../lib/repo/supabase.ts";
import { emptyInvoice, type Doc } from "../lib/schema.ts";
import { retryable, retryDelaySeconds, runWorker, workerAuthorized } from "../lib/worker.ts";
import { pending } from "./next-server-stub.mjs";
import { asService, givePlan, migrate } from "./pglite.ts";
import { pgrest } from "./postgrest.ts";
import { signInAs, USER_A, USER_B } from "./supabase-server-stub.mjs";
import { buildPdf } from "./synthetic-pdf.ts";
import { MAX_ACTIVE_WORKERS } from "../lib/dispatch.ts";

const SAMPLE = fs.readFileSync("samples/sample-invoice.pdf");
const SECRET = "test-worker-secret-0123456789abcdef";
const db = new PGlite();
const client = () => pgrest(db);
const queue = createJobQueue(client);
Object.assign(repo, createSupabaseRepo(client)); // the app's repository (pipeline, routes) is now Postgres on PGlite
jobs.queue = queue;
const fast = { heartbeatMs: 20, leaseSeconds: 30 };

before(async () => {
  await migrate(db);
  await db.query("insert into auth.users (id) values ($1), ($2)", [USER_A, USER_B]);
  await givePlan(db, [USER_A, USER_B]); // these tests are about the queue, not plan limits
});
beforeEach(async () => {
  await db.exec("delete from public.documents; delete from public.provider_cooldowns;"); // jobs, invoices and line items go by cascade
  signInAs(USER_A);
  process.env.EXTRACTION_WORKER_SECRET = SECRET;
});

type JobRow = { id: string; status: string; attempts: number; locked_by: string | null; locked_until: Date | null; run_after: Date; last_error: string | null; finished_at: Date | null };
const jobOf = async (docId: string) => (await db.query<JobRow>("select * from public.extraction_jobs where document_id = $1 order by created_at desc limit 1", [docId])).rows[0];
const jobCount = async (docId: string) => (await db.query<{ n: number }>("select count(*)::int as n from public.extraction_jobs where document_id = $1", [docId])).rows[0].n;
const expire = (jobId: string) => db.query("update public.extraction_jobs set locked_until = now() - interval '1 second' where id = $1", [jobId]);
const makeDue = (jobId: string) => db.query("update public.extraction_jobs set run_after = now() where id = $1", [jobId]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(f: () => Promise<boolean>) {
  for (let i = 0; i < 300; i++, await sleep(10)) if (await f()) return;
  throw new Error("timed out waiting");
}

async function addDoc(o: Partial<Doc> = {}, pdf: Buffer = SAMPLE): Promise<Doc> {
  const at = new Date().toISOString();
  const d: Doc = { id: randomUUID(), userId: USER_A, fileName: "a.pdf", size: 1, pages: 1, status: "queued", extractor: null, error: null, invoice: null, issues: [], quality: { kind: "digital", scannedPages: [], warnings: [], acknowledgedAt: null }, createdAt: at, updatedAt: at, ...o };
  savePdf(d.id, pdf);
  await repo.insertDocument(d);
  return d;
}
async function queued(o: Partial<Doc> = {}, pdf?: Buffer) {
  const d = await addDoc(o, pdf);
  assert.deepEqual(await startExtraction(d.userId, [d.id]), []);
  return d;
}

/** files.get waits until release(); its real bytes are read afterwards. */
function hold(t: TestContext) {
  const orig = files.get.bind(files);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  t.mock.method(files, "get", async (u: string, id: string) => (await gate, orig(u, id)));
  return release;
}
const failWith = (t: TestContext, ...errors: unknown[]) => {
  let n = 0;
  t.mock.method(files, "get", async () => { throw errors[Math.min(n++, errors.length - 1)]; });
};
const status = (s: number) => Object.assign(new Error(`AI provider error ${s}`), { status: s });

// ---------- lifecycle ----------

test("enqueued job is claimed, extracted, saved with its line items and completed in one go", async () => {
  const d = await queued();
  assert.deepEqual([(await jobOf(d.id)).status, (await jobOf(d.id)).attempts], ["queued", 0]);
  assert.equal(pending.length, 0, "no after(): the queue runs it");

  const r = await runWorker(queue);
  assert.deepEqual([r.claimed, r.outcomes], [1, ["completed"]]);
  const job = await jobOf(d.id);
  assert.deepEqual([job.status, job.attempts, job.locked_by, job.locked_until, job.last_error], ["succeeded", 1, null, null, null]);
  assert.ok(job.finished_at);

  const doc = (await repo.getDocument(USER_A, d.id))!;
  assert.deepEqual([doc.status, doc.invoice?.total, doc.error], ["needs_review", 802.13, null]);
  const items = await db.query<{ n: number }>("select count(*)::int as n from public.invoice_line_items li join public.invoices i on i.id = li.invoice_id where i.document_id = $1", [d.id]);
  assert.equal(items.rows[0].n, doc.invoice!.lineItems.length);
  assert.ok(items.rows[0].n > 0);

  // Owner isolation: the other account sees nothing.
  assert.equal(await repo.getDocument(USER_B, d.id), undefined);
  assert.deepEqual(await repo.listDocuments(USER_B), []);

  // Completed jobs never run again.
  assert.deepEqual((await runWorker(queue)).claimed, 0);
  assert.equal((await jobOf(d.id)).attempts, 1);
});

test("duplicate enqueue is a no-op, even concurrently; only the owner's queued documents are enqueued", async () => {
  const d = await addDoc();
  const [a, b] = await Promise.all([queue.enqueue(USER_A, d.id), queue.enqueue(USER_A, d.id)]);
  assert.ok(a);
  assert.equal(a, b);
  assert.equal(await queue.enqueue(USER_A, d.id), a);
  assert.equal(await jobCount(d.id), 1);

  assert.equal(await queue.enqueue(USER_B, d.id), null, "another account's document");
  const held = await addDoc({ status: "on_hold" });
  assert.equal(await queue.enqueue(USER_A, held.id), null, "held for a quality decision");
  assert.equal(await jobCount(held.id), 0);
  await assert.rejects(queue.enqueue(USER_A, "not-a-uuid"), (e) => e instanceof RepoError && e.code === "validation");
});

test("several workers at once: every job is claimed by exactly one", async () => {
  const [d1, d2] = [await queued(), await queued()];
  const runs = await Promise.all([runWorker(queue), runWorker(queue), runWorker(queue)]);
  assert.deepEqual(runs.map((r) => r.claimed).sort(), [0, 1, 1]);
  for (const d of [d1, d2]) assert.deepEqual([(await jobOf(d.id)).status, (await jobOf(d.id)).attempts], ["succeeded", 1]);
});

// A fake clock: reading it advances 1 ms (the old code failed on exactly that), and tick() jumps it.
function clock() {
  let t = 0;
  return { now: () => t++, tick: (ms: number) => void (t += ms) };
}

test("budget: a default invocation claims a due job even though the clock moves", async () => {
  const d = await queued();
  const r = await runWorker(queue, { now: clock().now });
  assert.deepEqual([r.claimed, r.outcomes], [1, ["completed"]]);
  assert.equal((await jobOf(d.id)).status, "succeeded");
});

test("budget: no job is claimed when the budget is below one job's maximum, or too little remains after a job", async () => {
  const d1 = await queued();
  let claims = 0;
  const c = clock();
  const spy: JobQueue = { ...queue, claim: async (w, s) => (claims++, c.tick(1.5 * 60_000), queue.claim(w, s)) };
  assert.equal((await runWorker(spy, { maxJobMs: 60_000, budgetMs: 59_999, now: c.now })).claimed, 0);
  assert.equal(claims, 0, "not even a claim: nothing would be left to run it");

  const d2 = await queued();
  const r = await runWorker(spy, { maxJobs: 2, maxJobMs: 60_000, budgetMs: 120_000, now: c.now });
  assert.equal(r.claimed, 1, "the first job used 90 s of 120 s; 30 s < 60 s remain");
  assert.equal(claims, 1);
  assert.deepEqual([(await jobOf(d1.id)).status, (await jobOf(d2.id)).status], ["succeeded", "queued"]);
});

test("a leased job can't be claimed by another worker until its lease expires", async () => {
  const d = await queued();
  const job = (await queue.claim("w1", 150))!;
  assert.equal(job.documentId, d.id);
  assert.equal(job.userId, USER_A, "owner comes from the row");
  assert.equal((await repo.getDocument(USER_A, d.id))!.status, "processing");
  assert.equal(await queue.claim("w2", 150), null);
  await expire(job.id);
  const again = (await queue.claim("w2", 150))!;
  assert.deepEqual([again.id, again.attempts], [job.id, 2]);
});

test("at most ten jobs hold a live lease; an expired lease frees a slot", async () => {
  const docs = [];
  for (let i = 0; i <= MAX_ACTIVE_WORKERS; i++) docs.push(await queued());
  const held = [];
  for (let i = 0; i < MAX_ACTIVE_WORKERS; i++) held.push((await queue.claim(`w${i}`, 150))!);
  assert.deepEqual(held.map((j) => j.documentId), docs.slice(0, MAX_ACTIVE_WORKERS).map((d) => d.id), "a lone customer fills every slot");
  assert.equal(await queue.claim("over", 150), null, "one more is refused");
  await expire(held[0].id);
  const again = (await queue.claim("over", 150))!;
  assert.equal(again.id, held[0].id, "crash recovery of the oldest job: the expired lease no longer counts");
  assert.equal(await queue.claim("over2", 150), null);
  assert.equal((await jobOf(docs.at(-1)!.id)).status, "queued");
});

test("fairness: two big batches share every slot, and a later customer gets the next free one", async () => {
  const a = [], b = [];
  for (let i = 0; i < 12; i++) a.push(await queued());
  for (let i = 0; i < 12; i++) b.push(await queued({ userId: USER_B }));
  let n = 0;
  const claim = () => queue.claim(`w${n++}`, 150);
  const held = [];
  for (let i = 0; i < MAX_ACTIVE_WORKERS; i++) held.push((await claim())!);
  assert.equal(held.filter((j) => j.userId === USER_B).length, MAX_ACTIVE_WORKERS / 2, "neither batch leaves slots idle or takes them all");
  assert.equal(await claim(), null, "global cap");

  // B leaves; A takes the freed slots. When B returns, its job goes before the rest of A's batch.
  await db.query("update public.extraction_jobs set status = 'succeeded', locked_by = null, locked_until = null where user_id = $1", [USER_B]);
  for (let i = 0; i < MAX_ACTIVE_WORKERS / 2; i++) assert.equal((await claim())!.userId, USER_A);
  const late = await queued({ userId: USER_B });
  await db.query("update public.extraction_jobs set status = 'succeeded', locked_by = null, locked_until = null where id = $1", [held.find((j) => j.userId === USER_A)!.id]);
  assert.equal((await claim())!.documentId, late.id);
});

test("last_claimed_at moves on every claim (retry, crash recovery); started_at keeps the first", async () => {
  const d = await queued();
  const stamps = async () => (await db.query<{ last: string; started: string }>("select last_claimed_at::text as last, started_at::text as started from public.extraction_jobs where document_id = $1", [d.id])).rows[0];
  const job = (await queue.claim("w1", 150))!;
  const first = await stamps();
  assert.equal(first.last, first.started);
  assert.equal(await queue.fail({ jobId: job.id, worker: "w1", attempt: 1, documentId: d.id }, { retry: true, delaySeconds: 0, lastError: "x", message: "Failed." }), "retrying");
  assert.equal((await stamps()).last, first.last, "queueing a retry is not a claim");
  const retry = (await queue.claim("w2", 150))!;
  const second = await stamps();
  assert.ok(second.last > first.last && second.started === first.started, "retry claim");
  await expire(retry.id);
  assert.equal((await queue.claim("w3", 150))!.attempts, 3);
  const third = await stamps();
  assert.ok(third.last > second.last && third.started === first.started, "crash-recovery claim");
});

test("renewal extends only a held, unexpired lease", async () => {
  await queued();
  const job = (await queue.claim("w1", 30))!;
  const lease: Lease = { jobId: job.id, worker: "w1", attempt: 1, documentId: job.documentId };
  const before = (await jobOf(job.documentId)).locked_until!;
  assert.equal(await queue.renew(lease, 600), true);
  assert.ok((await jobOf(job.documentId)).locked_until! > before);
  assert.equal(await queue.renew({ ...lease, worker: "w2" }, 600), false);
  assert.equal(await queue.renew({ ...lease, attempt: 2 }, 600), false);
  await expire(job.id);
  assert.equal(await queue.renew(lease, 600), false, "an expired lease is gone even before anyone reclaims it");
});

test("heartbeats keep the lease alive during a long extraction", async (t) => {
  const d = await queued();
  const release = hold(t);
  let renewed = 0;
  const spy: JobQueue = { ...queue, renew: async (l, s) => (renewed++, queue.renew(l, s)) };
  const run = runWorker(spy, fast);
  await until(async () => (await jobOf(d.id)).status === "running");
  const first = (await jobOf(d.id)).locked_until!;
  await until(async () => renewed >= 3);
  assert.ok((await jobOf(d.id)).locked_until! > first);
  release();
  assert.deepEqual((await run).outcomes, ["completed"]);
});

// ---------- crashes, lease loss, stale workers ----------

test("a crashed worker's job is recovered after its lease expires, and the stale worker can't touch it", async () => {
  const d = await queued();
  const crashed = (await queue.claim("w-crashed", 150))!; // never finishes
  const stale: Lease = { jobId: crashed.id, worker: "w-crashed", attempt: 1, documentId: d.id };
  assert.equal((await runWorker(queue)).claimed, 0, "still leased");
  await expire(crashed.id);

  assert.deepEqual((await runWorker(queue)).outcomes, ["completed"]);
  assert.deepEqual([(await jobOf(d.id)).status, (await jobOf(d.id)).attempts], ["succeeded", 2]);

  // The user reviews the recovered result; the stale worker then comes back with its own.
  await repo.updateDocuments(USER_A, (docs) => {
    const x = docs.find((y) => y.id === d.id)!;
    Object.assign(x, { status: "ready", review: { reviewedAt: new Date().toISOString(), corrections: [] } });
  });
  await assert.rejects(extractAndSave(USER_A, d.id, stale), (e) => e instanceof RepoError && e.code === "lease_lost");
  assert.equal(await queue.renew(stale, 150), false);
  assert.equal(await queue.fail(stale, { retry: false, delaySeconds: 0, lastError: "x", message: "Failed." }), "lease_lost");
  const doc = (await repo.getDocument(USER_A, d.id))!;
  assert.equal(doc.status, "ready");
  assert.ok(doc.review?.reviewedAt);
  assert.equal((await jobOf(d.id)).status, "succeeded");
});

test("lease lost during extraction: the result is discarded and the new holder is untouched", async (t) => {
  const d = await queued();
  const release = hold(t);
  const run = runWorker(queue, fast);
  await until(async () => (await jobOf(d.id)).status === "running");
  // Another worker reclaims it (as after an expiry while this one stalled).
  await db.query("update public.extraction_jobs set locked_by = 'w-other', attempts = attempts + 1, locked_until = now() + interval '5 minutes' where document_id = $1", [d.id]);
  release();
  assert.deepEqual((await run).outcomes, ["lease_lost"]);
  const job = await jobOf(d.id);
  assert.deepEqual([job.status, job.locked_by, job.attempts], ["running", "w-other", 2]);
  const doc = (await repo.getDocument(USER_A, d.id))!;
  assert.deepEqual([doc.status, doc.invoice], ["processing", null]);
});

test("a job whose last attempt's worker died fails, with its document, at the next claim", async () => {
  const d = await addDoc({ status: "processing" });
  await db.query("insert into public.extraction_jobs (user_id, document_id, kind, status, attempts, locked_by, locked_until) values ($1, $2, 'invoice', 'running', 3, 'w-dead', now() - interval '1 second')", [USER_A, d.id]);
  assert.equal((await runWorker(queue)).claimed, 0);
  assert.deepEqual([(await jobOf(d.id)).status, (await jobOf(d.id)).attempts], ["failed", 3]);
  const doc = (await repo.getDocument(USER_A, d.id))!;
  assert.equal(doc.status, "failed");
  assert.match(doc.error!, /timed out.*Reprocess/);
});

test("a document deleted mid-extraction (no heartbeat in between): the save finds it gone and completes; nothing is written back", async (t) => {
  const d = await queued();
  const release = hold(t);
  let renewed = 0;
  const spy: JobQueue = { ...queue, renew: async (l, s) => (renewed++, queue.renew(l, s)) };
  const run = runWorker(spy, { heartbeatMs: 60_000, leaseSeconds: 30 }); // no beat fires during this test
  await until(async () => (await jobOf(d.id))?.status === "running");
  assert.deepEqual(await repo.deleteDocuments(USER_A, [d.id]), [d.id]);
  release();
  assert.deepEqual((await run).outcomes, ["completed"], "the missing-document path, result \"gone\"");
  assert.equal(renewed, 0);
  assert.equal(await jobCount(d.id), 0);
  assert.equal(await invoiceCount(d.id), 0);
  assert.equal(await repo.getDocument(USER_A, d.id), undefined);
});

test("a document deleted mid-extraction: the next lease renewal finds its job gone and the result is discarded", async (t) => {
  const d = await queued();
  const release = hold(t);
  let deleted = false;
  let sawLost!: () => void;
  const lost = new Promise<void>((r) => (sawLost = r));
  const spy: JobQueue = { ...queue, renew: async (l, s) => {
    const held = await queue.renew(l, s);
    if (deleted && !held) sawLost();
    return held;
  } };
  const run = runWorker(spy, fast);
  await until(async () => (await jobOf(d.id))?.status === "running");
  assert.deepEqual(await repo.deleteDocuments(USER_A, [d.id]), [d.id]);
  deleted = true;
  await lost; // a renewal returned false for the deleted job; files.get is still held
  release();
  assert.deepEqual((await run).outcomes, ["lease_lost"]);
  assert.equal(await jobCount(d.id), 0);
  assert.equal(await invoiceCount(d.id), 0);
  assert.equal(await repo.getDocument(USER_A, d.id), undefined);
});

// ---------- retries ----------

test("5xx is retried with backoff, then fails for good at max attempts", async (t) => {
  const d = await queued();
  failWith(t, status(503), status(503), status(503));

  assert.deepEqual((await runWorker(queue)).outcomes, ["retrying"]);
  let job = await jobOf(d.id);
  assert.deepEqual([job.status, job.attempts, job.locked_by], ["queued", 1, null]);
  assert.ok(job.run_after.getTime() > Date.now() + (retryDelaySeconds(1) - 10) * 1000, "first retry about 60 s out");
  assert.match(job.last_error!, /503/);
  let doc = (await repo.getDocument(USER_A, d.id))!;
  assert.deepEqual([doc.status, doc.error], ["queued", null]);
  assert.equal((await runWorker(queue)).claimed, 0, "backoff is respected");

  await makeDue(job.id);
  assert.deepEqual((await runWorker(queue)).outcomes, ["retrying"]);
  job = await jobOf(d.id);
  assert.equal(job.attempts, 2);
  assert.ok(job.run_after.getTime() > Date.now() + (retryDelaySeconds(2) - 10) * 1000, "second retry about 120 s out");

  await makeDue(job.id);
  assert.deepEqual((await runWorker(queue)).outcomes, ["failed"]);
  job = await jobOf(d.id);
  assert.deepEqual([job.status, job.attempts], ["failed", 3]);
  doc = (await repo.getDocument(USER_A, d.id))!;
  assert.equal(doc.status, "failed");
  assert.match(doc.error!, /temporarily unavailable/i);

  await makeDue(job.id);
  assert.equal((await runWorker(queue)).claimed, 0, "a failed job is never claimed");
});

test("temporary storage failures are retried", async (t) => {
  const d = await queued();
  failWith(t, new RepoError("unavailable", "files.get"));
  assert.deepEqual((await runWorker(queue)).outcomes, ["retrying"]);
  assert.equal((await jobOf(d.id)).status, "queued");
});

test("non-retryable failures fail at the first attempt with a safe message", async (t) => {
  const scanned = await queued({}, buildPdf([{ text: [] }])); // real heuristic error: no text layer
  assert.deepEqual((await runWorker(queue)).outcomes, ["failed"]);
  assert.deepEqual([(await jobOf(scanned.id)).status, (await jobOf(scanned.id)).attempts], ["failed", 1]);
  const doc = (await repo.getDocument(USER_A, scanned.id))!;
  assert.equal(doc.status, "failed");
  assert.doesNotMatch(doc.error!, /gemini|openrouter|_API_KEY/i);

  const d = await queued();
  failWith(t, status(401));
  assert.deepEqual((await runWorker(queue)).outcomes, ["failed"]);
  assert.match((await repo.getDocument(USER_A, d.id))!.error!, /temporarily unavailable/);
});

test("retry classification", () => {
  for (const s of [429, 500, 502, 503, 504]) assert.equal(retryable(status(s)), true, String(s));
  for (const s of [400, 401, 403, 404, 413]) assert.equal(retryable(status(s)), false, String(s));
  assert.equal(retryable(Object.assign(new Error("The AI provider took too long to respond."), { transient: true })), false, "timeouts are not retried");
  assert.equal(retryable(new SyntaxError("bad json")), false);
  assert.equal(retryable(new RepoError("not_found", "files.get")), false);
  assert.equal(retryable(new RepoError("config", "files.get")), false);
});

// ---------- the completion transaction ----------

test("completion is all-or-nothing, owner-checked and only for settled statuses", async () => {
  const d = await queued();
  const job = (await queue.claim("w1", 150))!;
  const version = Number((await db.query<{ v: string }>("select version as v from public.documents where id = $1", [d.id])).rows[0].v);
  const complete = (o: { user?: string; status?: string; invoice?: unknown } = {}) =>
    asService<{ outcome: string }>(db, "select * from public.complete_extraction_job($1, 'w1', 1, $2, $3, $4, $5, 'heuristic', null, '[]', null, $6, $7)",
      [job.id, o.user ?? USER_A, d.id, version, o.status ?? "needs_review", JSON.stringify(o.invoice ?? { not: "an invoice" }), "[]"]);

  await assert.rejects(complete(), /invalid invoice/);
  await assert.rejects(complete({ status: "processing" }), /invalid status/);
  assert.equal((await complete({ user: USER_B })).rows[0].outcome, "lease_lost", "another owner's document");
  const after = await jobOf(d.id);
  assert.deepEqual([after.status, after.attempts, after.locked_by], ["running", 1, "w1"], "rolled back: still running, still leased");
  assert.equal((await db.query<{ n: number }>("select count(*)::int as n from public.invoices where document_id = $1", [d.id])).rows[0].n, 0);
  assert.equal((await repo.getDocument(USER_A, d.id))!.status, "processing");
});

const version = async (docId: string) => Number((await db.query<{ v: string }>("select version as v from public.documents where id = $1", [docId])).rows[0].v);
const invoiceCount = async (docId: string) => (await db.query<{ n: number }>("select count(*)::int as n from public.invoices where document_id = $1", [docId])).rows[0].n;
const docRow = async (docId: string) => {
  const r = (await db.query<{ status: string; version: string; error: string | null }>("select status, version, error from public.documents where id = $1", [docId])).rows[0];
  return { status: r.status, version: Number(r.version), error: r.error };
};

/** A valid extraction result for `d` as complete_extraction_job arguments; `edit` may break it on purpose. */
function resultRows(d: Doc, edit: (r: ReturnType<typeof docToRows>) => void = () => {}) {
  const invoice = { ...emptyInvoice(), invoiceNumber: "INV-1", total: 10, lineItems: [{ description: "x", sku: null, quantity: 1, unit: null, unitPrice: 10, discount: null, taxRate: null, taxAmount: null, lineTotal: 10, sourcePage: 1, hsnCode: null }] };
  const r = docToRows({ ...d, status: "needs_review", extractor: "heuristic", invoice, review: { reviewedAt: null, corrections: [] } });
  edit(r);
  return r;
}
type Call = { job: string; worker?: string; attempt?: number; user?: string; doc: Doc; docId?: string; version: number; edit?: (r: ReturnType<typeof docToRows>) => void };
const complete = async (c: Call) => {
  const r = resultRows(c.doc, c.edit);
  const { rows } = await asService<{ outcome: string; current_version: string | null }>(db,
    "select * from public.complete_extraction_job($1, $2, $3, $4, $5, $6, 'needs_review', 'heuristic', null, '[]', $7, $8, $9)",
    [c.job, c.worker ?? "w1", c.attempt ?? 1, c.user ?? USER_A, c.docId ?? c.doc.id, c.version, JSON.stringify(r.document.quality), JSON.stringify(r.invoice), JSON.stringify(r.lineItems)]);
  return rows[0];
};

test("completion rejects an expired lease, a stale attempt, another worker, and mismatched user or document ids", async () => {
  const d = await queued();
  const other = await queued(); // same owner, different document
  const job = (await queue.claim("w1", 150))!;
  assert.equal(job.documentId, d.id);
  const v = await version(d.id);
  const unchanged = async () => {
    assert.deepEqual(await docRow(d.id), { status: "processing", version: v, error: null });
    assert.equal(await invoiceCount(d.id), 0);
    const j = await jobOf(d.id);
    assert.deepEqual([j.status, j.attempts, j.locked_by], ["running", 1, "w1"]);
  };

  assert.equal((await complete({ job: job.id, attempt: 2, doc: d, version: v })).outcome, "lease_lost", "stale attempt");
  assert.equal((await complete({ job: job.id, attempt: 0, doc: d, version: v })).outcome, "lease_lost", "older attempt");
  assert.equal((await complete({ job: job.id, worker: "w2", doc: d, version: v })).outcome, "lease_lost", "another worker");
  assert.equal((await complete({ job: job.id, user: USER_B, doc: d, version: v })).outcome, "lease_lost", "another owner");
  const otherV = await version(other.id);
  const otherDoc = { ...other };
  assert.equal((await complete({ job: job.id, doc: otherDoc, version: otherV })).outcome, "lease_lost", "job is not that document's");
  assert.deepEqual([(await docRow(other.id)).status, await invoiceCount(other.id)], ["queued", 0]);
  assert.equal((await complete({ job: randomUUID(), doc: d, version: v })).outcome, "lease_lost", "no such job");
  await unchanged();

  const vc = await complete({ job: job.id, doc: d, version: v - 1 });
  assert.deepEqual([vc.outcome, Number(vc.current_version)], ["version_conflict", v]);
  await unchanged();

  const held = (await jobOf(d.id)).locked_until;
  await expire(job.id);
  assert.equal((await complete({ job: job.id, doc: d, version: v })).outcome, "lease_lost", "expired, not yet reclaimed");
  assert.equal(await invoiceCount(d.id), 0);
  await db.query("update public.extraction_jobs set locked_until = $2 where id = $1", [job.id, held]);

  assert.equal((await complete({ job: job.id, doc: d, version: v })).outcome, "saved");
  assert.deepEqual([(await docRow(d.id)).status, await invoiceCount(d.id), (await jobOf(d.id)).status], ["needs_review", 1, "succeeded"]);
});

test("completion never overwrites a document that left 'processing'; the job is cancelled", async () => {
  for (const status of ["ready", "needs_review", "failed", "queued", "on_hold"]) {
    const d = await queued();
    const job = (await queue.claim("w1", 150))!;
    assert.equal(job.documentId, d.id);
    await db.query("update public.documents set status = $2, error = 'changed elsewhere' where id = $1", [d.id, status]);
    const v = await version(d.id);
    assert.equal((await complete({ job: job.id, doc: d, version: v })).outcome, "document_changed", status);
    assert.deepEqual(await docRow(d.id), { status, version: v, error: "changed elsewhere" }, `${status}: untouched`);
    assert.equal(await invoiceCount(d.id), 0);
    const j = await jobOf(d.id);
    assert.deepEqual([j.status, j.locked_by, j.last_error], ["cancelled", null, "document changed during extraction"]);
    await db.query("delete from public.documents where id = $1", [d.id]);
  }
});

test("completion after the document was deleted saves nothing (its job went with it)", async () => {
  const d = await queued();
  const job = (await queue.claim("w1", 150))!;
  const v = await version(d.id);
  await repo.deleteDocuments(USER_A, [d.id]);
  assert.equal((await complete({ job: job.id, doc: d, version: v })).outcome, "lease_lost");
  assert.equal(await invoiceCount(d.id), 0);
  assert.equal(await jobCount(d.id), 0);
});

test("the repository turns a changed document into lease_lost and the worker discards the result", async (t) => {
  const d = await queued();
  const release = hold(t);
  const run = runWorker(queue, fast);
  await until(async () => (await jobOf(d.id)).status === "running");
  await db.query("update public.documents set status = 'failed', error = 'reset by support' where id = $1", [d.id]);
  release();
  assert.deepEqual((await run).outcomes, ["lease_lost"]);
  const doc = await docRow(d.id);
  assert.deepEqual([doc.status, doc.error, await invoiceCount(d.id)], ["failed", "reset by support", 0]);
  assert.equal((await jobOf(d.id)).status, "cancelled");
});

test("rollback: a real constraint failure after the document update leaves document, invoice and job as they were", async () => {
  const d = await queued();
  const job = (await queue.claim("w1", 150))!;
  const v = await version(d.id);
  // source_page 0 passes the JSON shape check but violates invoice_line_items.source_page > 0. Line items are inserted
  // last, after save_document_state has already updated the document row and inserted the invoice row.
  await assert.rejects(complete({ job: job.id, doc: d, version: v, edit: (r) => { r.lineItems[0].source_page = 0; } }), /source_page|check constraint/);
  assert.deepEqual(await docRow(d.id), { status: "processing", version: v, error: null }, "document update rolled back");
  assert.equal(await invoiceCount(d.id), 0, "invoice insert rolled back");
  const j = await jobOf(d.id);
  assert.deepEqual([j.status, j.attempts, j.locked_by, j.finished_at], ["running", 1, "w1", null], "job not completed");
  // The same lease can still complete with a valid result.
  assert.equal((await complete({ job: job.id, doc: d, version: v })).outcome, "saved");
});

test("fail_extraction_job: expired lease, stale attempt, unknown job and deleted document change nothing", async () => {
  const d = await queued();
  const job = (await queue.claim("w1", 150))!;
  const lease: Lease = { jobId: job.id, worker: "w1", attempt: 1, documentId: d.id };
  const f = { retry: true, delaySeconds: 0, lastError: "x", message: "Failed." };
  assert.equal(await queue.fail({ ...lease, attempt: 2 }, f), "lease_lost");
  assert.equal(await queue.fail({ ...lease, worker: "w2" }, f), "lease_lost");
  assert.equal(await queue.fail({ ...lease, jobId: randomUUID() }, f), "lease_lost");
  await expire(job.id);
  assert.equal(await queue.fail(lease, f), "lease_lost");
  assert.deepEqual([(await jobOf(d.id)).status, (await docRow(d.id)).status], ["running", "processing"]);
  await repo.deleteDocuments(USER_A, [d.id]); // its expired job would be reclaimed next

  const d2 = await queued();
  const job2 = (await queue.claim("w1", 150))!;
  assert.equal(job2.documentId, d2.id);
  await repo.deleteDocuments(USER_A, [d2.id]);
  assert.equal(await queue.fail({ jobId: job2.id, worker: "w1", attempt: 1, documentId: d2.id }, f), "lease_lost");
});

test("claim cancels a job whose document is not awaiting extraction and takes the next eligible one", async () => {
  const ineligible = await addDoc({ status: "ready" });
  await db.query("insert into public.extraction_jobs (user_id, document_id, kind, run_after) values ($1, $2, 'invoice', now() - interval '1 minute')", [USER_A, ineligible.id]);
  const d = await queued();
  const job = (await queue.claim("w1", 150))!;
  assert.equal(job.documentId, d.id);
  const j = await jobOf(ineligible.id);
  assert.deepEqual([j.status, j.last_error], ["cancelled", "document was not awaiting extraction"]);
  assert.equal((await docRow(ineligible.id)).status, "ready", "never touched");
  assert.equal(await queue.claim("w2", 150), null);
});

test("enqueue refuses missing, non-queued and other owners' documents", async () => {
  assert.equal(await queue.enqueue(USER_A, randomUUID()), null, "missing");
  for (const status of ["processing", "needs_review", "ready", "failed", "on_hold"] as const) {
    const d = await addDoc({ status });
    assert.equal(await queue.enqueue(USER_A, d.id), null, status);
    assert.equal(await jobCount(d.id), 0);
  }
});

test("invalid queue arguments are refused with a data-exception SQLSTATE", async () => {
  await assert.rejects(queue.claim("w1", 5), (e) => e instanceof RepoError && e.code === "validation" && e.sqlState === "22023");
  await assert.rejects(queue.claim("", 150), (e) => e instanceof RepoError && e.sqlState === "22023");
  const lease: Lease = { jobId: randomUUID(), worker: "w1", attempt: 1, documentId: randomUUID() };
  await assert.rejects(queue.renew(lease, 5000), (e) => e instanceof RepoError && e.sqlState === "22023");
});

// ---------- lease loss stops the work ----------

test("a heartbeat that reports the lease lost stops extraction before anything is saved", async (t) => {
  const d = await queued();
  const release = hold(t);
  let renewCalls = 0;
  // The database still says this worker holds the lease, so without the abort the fenced save would succeed.
  const lying: JobQueue = { ...queue, renew: async () => (renewCalls++, false) };
  const run = runWorker(lying, fast);
  await until(async () => renewCalls > 0);
  release();
  assert.deepEqual((await run).outcomes, ["lease_lost"]);
  assert.equal((await docRow(d.id)).status, "processing");
  assert.equal(await invoiceCount(d.id), 0);
  const j = await jobOf(d.id);
  assert.equal(j.status, "running");
  assert.match(j.locked_by!, /^worker-/);
});

// ---------- lease loss during an in-flight provider call ----------

const GEMINI = "generativelanguage.googleapis.com";
const geminiOk = () => Response.json({ status: "completed", steps: [{ type: "model_output", content: [{ type: "text", text: JSON.stringify({ ...emptyInvoice(), supplierName: "Northwind Office Supply LLC", invoiceNumber: "INV-1", total: 10 }) }] }] });
/** Never answers; rejects only when the request is aborted, like a real fetch. */
const inFlight = (signal: AbortSignal) => new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
/** Gemini becomes the active extractor (a throwaway .env.local) and every request goes to `reply`; no network. */
function gemini(t: TestContext, reply: (signal: AbortSignal, n: number) => Promise<Response>) {
  const cwd = process.cwd();
  const extractor = process.env.EXTRACTOR;
  const realFetch = globalThis.fetch;
  process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), "gem-")));
  fs.writeFileSync(".env.local", "GEMINI_API_KEY=g-test-key\n");
  delete process.env.EXTRACTOR;
  const calls: AbortSignal[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    assert.equal(new URL(url).host, GEMINI);
    calls.push(init.signal!);
    return reply(init.signal!, calls.length);
  }) as typeof fetch;
  t.after(() => {
    process.chdir(cwd);
    process.env.EXTRACTOR = extractor;
    globalThis.fetch = realFetch;
  });
  return calls;
}
// The database refuses leases under 30 s, so it gets 30 s while the worker is told `leaseSeconds` (2 s or 1 s): the
// worker's local deadline then fires within the test, and the tests check its timing against the lease it was told.
const dbLease = (q: JobQueue): JobQueue => ({ ...q, claim: (w) => q.claim(w, 30), renew: (l) => q.renew(l, 30) });

test("renewals that keep failing: the worker aborts its in-flight provider call before another worker could reclaim the job", async (t) => {
  const d = await queued();
  let abortedAfter = -1;
  const t0 = performance.now();
  const calls = gemini(t, (signal, n) => {
    if (n > 1) return Promise.resolve(geminiOk());
    signal.addEventListener("abort", () => (abortedAfter = performance.now() - t0));
    return inFlight(signal);
  });
  let renewCalls = 0;
  // The database is unreachable from this worker: no renewal ever says "lost", it just fails.
  const unreachable: JobQueue = { ...dbLease(queue), renew: async () => { renewCalls++; throw new RepoError("unavailable", "renew_extraction_lease"); } };
  const r = await runWorker(unreachable, { heartbeatMs: 20, leaseSeconds: 2 }); // local deadline 1.6 s
  assert.deepEqual(r.outcomes, ["lease_lost"]);
  assert.ok(abortedAfter >= 1500 && abortedAfter < 2000, `aborted ${abortedAfter} ms after the claim was sent: at 80% of the 2 s lease, before it ends`);
  assert.ok(renewCalls > 0);
  assert.equal(calls.length, 1, "no retry or fallback started");
  assert.ok(calls[0].aborted, "the in-flight provider request was aborted");
  assert.deepEqual([(await jobOf(d.id)).status, (await docRow(d.id)).status, await invoiceCount(d.id)], ["running", "processing", 0]);

  // Only once the lease expires does another worker claim it and make the job's second provider call.
  assert.equal((await runWorker(queue)).claimed, 0, "still leased");
  await expire((await jobOf(d.id)).id);
  assert.deepEqual((await runWorker(queue)).outcomes, ["completed"]);
  assert.equal(calls.length, 2);
  assert.deepEqual([(await jobOf(d.id)).status, (await jobOf(d.id)).attempts], ["succeeded", 2]);
});

test("past MAX_JOB_MS the worker stops renewing and aborts its in-flight provider call before its lease runs out", async (t) => {
  const d = await queued();
  const calls = gemini(t, inFlight);
  let renewCalls = 0;
  const spy: JobQueue = { ...dbLease(queue), renew: async (l, s) => (renewCalls++, queue.renew(l, s)) };
  const t0 = performance.now();
  const r = await runWorker(spy, { heartbeatMs: 20, leaseSeconds: 2, maxJobMs: 0 });
  const ms = performance.now() - t0;
  assert.deepEqual(r.outcomes, ["lease_lost"]);
  assert.equal(renewCalls, 0);
  assert.deepEqual([calls.length, calls[0].aborted], [1, true]);
  assert.ok(ms >= 1500 && ms < 2000, `${ms} ms`);
  assert.equal((await jobOf(d.id)).status, "running", "nothing recorded: the lease runs out and the job is reclaimed");
});

test("successful renewals keep moving the local lease deadline: a provider call longer than the lease completes", async (t) => {
  const d = await queued();
  const calls = gemini(t, async () => (await sleep(1500), geminiOk()));
  const r = await runWorker(dbLease(queue), { heartbeatMs: 20, leaseSeconds: 1 }); // local deadline 0.8 s, renewed every 20 ms
  assert.deepEqual(r.outcomes, ["completed"]);
  assert.deepEqual([calls.length, calls[0].aborted], [1, false]);
  assert.equal((await docRow(d.id)).status, "needs_review");
});

test("extractAndSave with an aborted signal stops and throws the abort reason", async () => {
  const d = await queued();
  const job = (await queue.claim("w1", 150))!;
  const reason = new RepoError("lease_lost", "renew_extraction_lease");
  const lease: Lease = { jobId: job.id, worker: "w1", attempt: 1, documentId: d.id };
  await assert.rejects(extractAndSave(USER_A, d.id, lease, AbortSignal.abort(reason)), (e) => e === reason);
  assert.deepEqual([(await docRow(d.id)).status, await invoiceCount(d.id), (await jobOf(d.id)).status], ["processing", 0, "running"]);
});

// ---------- stale-document sweep ----------

test("the 15-minute sweep fails orphaned documents but never one with a live job", async () => {
  const old = new Date(Date.now() - 60 * 60_000).toISOString();
  const active = await addDoc({ status: "processing", createdAt: old, updatedAt: old });
  await db.query("insert into public.extraction_jobs (user_id, document_id, kind, status, attempts, locked_by, locked_until) values ($1, $2, 'invoice', 'running', 1, 'w1', now() + interval '2 minutes')", [USER_A, active.id]);
  const waiting = await addDoc({ status: "queued", createdAt: old, updatedAt: old });
  await db.query("insert into public.extraction_jobs (user_id, document_id, kind) values ($1, $2, 'invoice')", [USER_A, waiting.id]);
  const orphan = await addDoc({ status: "queued", createdAt: old, updatedAt: old });

  const list = await repo.listDocuments(USER_A);
  const by = (id: string) => list.find((x) => x.id === id)!;
  assert.equal(by(active.id).status, "processing");
  assert.equal(by(waiting.id).status, "queued");
  assert.deepEqual([by(orphan.id).status, by(orphan.id).error], ["failed", "Processing was interrupted. Click Reprocess to try again."]);
});

// ---------- routes ----------

const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const patch = (id: string, body: unknown) => docRoute.PATCH(new Request(`http://test.local/api/documents/${id}`, { method: "PATCH", body: JSON.stringify(body) }), ctx(id));
const trigger = (auth?: string) => workerRoute.POST(new Request("http://test.local/internal/worker", { method: "POST", headers: auth ? { authorization: auth } : {} }));

test("upload enqueues durable jobs and returns at once; the worker route runs them", async () => {
  const fd = new FormData();
  fd.append("files", new File([new Uint8Array(SAMPLE)], "inv.pdf", { type: "application/pdf" }));
  const res = await docsRoute.POST(new Request("http://test.local/api/documents", { method: "POST", body: fd }));
  assert.equal(res.status, 201);
  const id = (await res.json()).results[0].id as string;
  assert.equal(pending.length, 0, "no after()");
  assert.equal((await jobOf(id)).status, "queued");
  assert.equal((await repo.getDocument(USER_A, id))!.status, "queued");

  const run = await trigger(`Bearer ${SECRET}`);
  assert.deepEqual(await run.json(), { claimed: 1, outcomes: ["completed"] });
  assert.equal((await repo.getDocument(USER_A, id))!.status, "needs_review");
});

test("reprocess enqueues one job, refuses while it is live, and never for another account", async () => {
  const d = await addDoc({ status: "failed", error: "x" });
  assert.equal((await patch(d.id, { action: "reprocess" })).status, 200);
  assert.equal((await jobOf(d.id)).status, "queued");
  assert.equal((await patch(d.id, { action: "reprocess" })).status, 409, "already queued");
  assert.equal(await jobCount(d.id), 1);

  signInAs(USER_B);
  const other = await addDoc({ status: "failed", error: "x" }); // USER_A's
  assert.equal((await patch(other.id, { action: "reprocess" })).status, 409);
  assert.equal(await jobCount(other.id), 0);
});

test("reprocess reports an enqueue failure and leaves the document retryable, not stuck queued", async (t) => {
  const d = await addDoc({ status: "failed", error: "x" });
  t.mock.method(queue, "enqueue", async () => { throw new RepoError("unavailable", "enqueue_extraction_job"); });
  assert.equal((await patch(d.id, { action: "reprocess" })).status, 503);
  const doc = (await repo.getDocument(USER_A, d.id))!;
  assert.deepEqual([doc.status, doc.error], ["failed", "Processing couldn't start. Click Reprocess to try again."]);
});

test("the worker route needs the exact server secret", async () => {
  await queued();
  for (const auth of [undefined, "Bearer wrong", `Bearer ${SECRET}x`, SECRET, `Basic ${SECRET}`]) assert.equal((await trigger(auth)).status, 401, String(auth));
  delete process.env.EXTRACTION_WORKER_SECRET;
  assert.equal((await trigger("Bearer ")).status, 401, "unset secret never matches");
  process.env.EXTRACTION_WORKER_SECRET = "short";
  assert.equal((await trigger("Bearer short")).status, 401, "too short to be accepted");
  assert.equal(workerAuthorized(`Bearer ${SECRET}`, SECRET), true);
  assert.equal(await db.query<{ n: number }>("select count(*)::int as n from public.extraction_jobs where status <> 'queued'").then((r) => r.rows[0].n), 0, "nothing ran");
});

// ---------- single-document writes: no whole-history reload ----------

test("a worker extraction loads only the invoices its duplicate checks involve, and flags both copies", async (t) => {
  const first = await queued();
  assert.deepEqual((await runWorker(queue)).outcomes, ["completed"]);
  const inv = (await repo.getDocument(USER_A, first.id))!.invoice!;
  const unrelated = await addDoc({ status: "ready", invoice: { ...inv, supplierName: "Unrelated Ltd" } });
  const foreign = await addDoc({ userId: USER_B, status: "needs_review", invoice: inv }); // same supplier, another account
  const copy = await queued();

  t.mock.method(repo, "updateDocuments", async () => { throw new Error("single-document write loaded every document"); });
  const real = repo.updateDocumentsIn.bind(repo);
  const seen: string[] = [];
  t.mock.method(repo, "updateDocumentsIn", (async (u: string, ids: string[], fn: (docs: Doc[]) => unknown, lease?: Lease) =>
    real(u, ids, (docs) => (seen.push(...docs.map((d) => d.id)), fn(docs)), lease)) as typeof repo.updateDocumentsIn);

  assert.deepEqual((await runWorker(queue)).outcomes, ["completed"]);
  assert.equal((await jobOf(copy.id)).status, "succeeded");
  const flags = async (u: string, id: string) => (await repo.getDocument(u, id))!.issues.filter((i) => i.kind === "duplicate").map((i) => i.relatedId);
  assert.deepEqual(await flags(USER_A, copy.id), [first.id]);
  assert.deepEqual(await flags(USER_A, first.id), [copy.id], "the sibling's flag is set in the second step");
  assert.deepEqual(await flags(USER_A, unrelated.id), []);
  assert.deepEqual(await flags(USER_B, foreign.id), []);
  assert.ok(seen.includes(first.id) && !seen.includes(unrelated.id) && !seen.includes(foreign.id));
});

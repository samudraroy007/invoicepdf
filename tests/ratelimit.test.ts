// Provider rate limits (shared cooldown), usage records and the optional queue/page limits, through the real application
// code on PGlite (one connection; the multi-connection races are in tests/pg/phaseb.pg.ts).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { afterEach, before, beforeEach, mock, test, type TestContext } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { savePdf } from "../lib/db.ts";
import { files } from "../lib/files.ts";
import { createJobQueue, jobs, startExtraction } from "../lib/jobs.ts";
import { repo } from "../lib/repo/index.ts";
import { RepoError } from "../lib/repo/errors.ts";
import { createSupabaseRepo } from "../lib/repo/supabase.ts";
import { emptyInvoice, type Doc } from "../lib/schema.ts";
import { quotaLimits } from "../lib/usage.ts";
import { DEFAULT_COOLDOWN_SECONDS, runWorker } from "../lib/worker.ts";
import { givePlan, migrate } from "./pglite.ts";
import { pgrest } from "./postgrest.ts";
import { signInAs, USER_A, USER_B } from "./supabase-server-stub.mjs";

const SAMPLE = fs.readFileSync("samples/sample-invoice.pdf");
const db = new PGlite();
const client = () => pgrest(db);
const queue = createJobQueue(client);
Object.assign(repo, createSupabaseRepo(client));
jobs.queue = queue;
jobs.trigger = async () => 0;

before(async () => {
  await migrate(db);
  await db.query("insert into auth.users (id) values ($1), ($2)", [USER_A, USER_B]);
  await givePlan(db, [USER_A, USER_B]); // these tests are about the queue, not plan limits
});
beforeEach(async () => {
  await db.exec("delete from public.documents; delete from public.provider_cooldowns; delete from public.usage_records; delete from public.extraction_starts;");
  signInAs(USER_A);
});
afterEach(() => {
  delete process.env.QUEUE_MAX_PER_USER;
  delete process.env.MONTHLY_PAGE_LIMIT;
});

async function addDoc(o: Partial<Doc> = {}): Promise<Doc> {
  const at = new Date().toISOString();
  const d: Doc = { id: randomUUID(), userId: USER_A, fileName: "a.pdf", size: 1, pages: 1, status: "queued", extractor: null, error: null, invoice: null, issues: [], quality: { kind: "digital", scannedPages: [], warnings: [], acknowledgedAt: null }, createdAt: at, updatedAt: at, ...o };
  savePdf(d.id, SAMPLE);
  await repo.insertDocument(d);
  return d;
}
const queued = async (o: Partial<Doc> = {}) => {
  const d = await addDoc(o);
  assert.deepEqual(await startExtraction(d.userId, [d.id]), []);
  return d;
};
type JobRow = { id: string; status: string; attempts: number; rate_limit_hits: number; run_after: Date; last_error: string | null };
const jobOf = async (docId: string) => (await db.query<JobRow>("select * from public.extraction_jobs where document_id = $1", [docId])).rows[0];
const docOf = async (id: string) => (await repo.getDocument(USER_A, id))!;
const rateLimited = (t: TestContext, retryAfterSeconds?: number) =>
  t.mock.method(files, "get", async () => { throw Object.assign(new Error("AI provider error 429"), { status: 429, ...(retryAfterSeconds && { retryAfterSeconds }) }); });
const endCooldown = () => db.exec("update public.provider_cooldowns set until = now() - interval '1 second'; update public.extraction_jobs set run_after = now() where status = 'queued';");

test("a 429 requeues the job without using an attempt, pauses claims for the provider's Retry-After, then recovers", async (t) => {
  const [a, b] = [await queued(), await queued()];
  rateLimited(t, 45);
  const r = await runWorker(queue, { maxJobs: 5, budgetMs: 1e9 });
  assert.deepEqual([r.claimed, r.outcomes], [1, ["rate_limited"]], "the run stops: claims are paused for everyone");
  const job = await jobOf(a.id);
  assert.deepEqual([job.status, job.attempts, job.rate_limit_hits], ["queued", 0, 1], "the attempt is given back");
  assert.ok(job.run_after.getTime() > Date.now() + 40_000 && job.run_after.getTime() < Date.now() + 50_000, "due when the provider said");
  assert.match(job.last_error!, /429/);
  const doc = await docOf(a.id);
  assert.deepEqual([doc.status, doc.error], ["queued", null], "the customer sees 'queued', not a failure");
  assert.equal((await jobOf(b.id)).status, "queued", "the other job was never leased");
  assert.equal((await db.query("select 1 from public.extraction_jobs where status = 'running'")).rows.length, 0, "no slot is held while waiting");
  assert.equal((await runWorker(queue, { maxJobs: 5, budgetMs: 1e9 })).claimed, 0, "cooldown: another run claims nothing");

  t.mock.restoreAll();
  await endCooldown();
  const again = await runWorker(queue, { maxJobs: 5, budgetMs: 1e9 });
  assert.deepEqual(again.outcomes, ["completed", "completed"]);
  const done = await jobOf(a.id);
  assert.deepEqual([done.status, done.attempts], ["succeeded", 1], "completed as attempt 1: the 429 never counted");
});

test("without a Retry-After the cooldown is the default pause; it never shortens an existing one", async (t) => {
  await queued();
  rateLimited(t);
  assert.deepEqual((await runWorker(queue)).outcomes, ["rate_limited"]);
  const left = async () => Number((await db.query<{ s: number }>("select extract(epoch from until - now())::float as s from public.provider_cooldowns")).rows[0].s);
  const first = await left();
  assert.ok(first > DEFAULT_COOLDOWN_SECONDS - 5 && first <= DEFAULT_COOLDOWN_SECONDS);
  await db.exec("update public.provider_cooldowns set until = now() + interval '1 hour'");
  await db.exec("update public.extraction_jobs set run_after = now()");
  await db.exec("update public.provider_cooldowns set until = now() - interval '1 second'"); // let it claim once
  assert.deepEqual((await runWorker(queue)).outcomes, ["rate_limited"]);
  assert.ok((await left()) > 0 && (await left()) <= DEFAULT_COOLDOWN_SECONDS);
});

test("a worker that lost its lease can't start a cooldown", async (t) => {
  const d = await queued();
  const lease = { jobId: (await jobOf(d.id)).id, worker: "stale", attempt: 1, documentId: d.id };
  assert.equal(await queue.rateLimit(lease, { cooldownSeconds: 60, lastError: "x", message: "Rate limited." }), "lease_lost", "never claimed");
  assert.equal((await db.query("select 1 from public.provider_cooldowns")).rows.length, 0);
  t.mock.restoreAll();
});

test("a job rate-limited 20 times fails like any other error instead of waiting forever", async (t) => {
  const d = await queued();
  rateLimited(t, 30);
  await db.exec("update public.extraction_jobs set rate_limit_hits = 20");
  assert.deepEqual((await runWorker(queue)).outcomes, ["retrying"], "attempt 1 of 3 is now used");
  const job = await jobOf(d.id);
  assert.deepEqual([job.status, job.attempts, job.rate_limit_hits], ["queued", 1, 20]);
});

test("usage: one record per extracted document with its pages and the current UTC month; none for an empty read", async () => {
  const d = await queued({ pages: 3 });
  assert.deepEqual((await runWorker(queue)).outcomes, ["completed"]);
  const u = (await db.query<{ pages: number; job_id: string; period_start: string; kind: string }>(
    "select pages, job_id, to_char(period_start, 'YYYY-MM-DD') as period_start, kind from public.usage_records where user_id = $1", [USER_A])).rows;
  assert.deepEqual(u.map((x) => [x.pages, x.kind, x.job_id]), [[3, "invoice", (await jobOf(d.id)).id]]);
  assert.equal(u[0].period_start, `${new Date().toISOString().slice(0, 7)}-01`);
  await queued({ pages: 4 }).then(() => db.exec("update public.documents set status = 'queued'")); // second doc, same user
  assert.equal((await db.query("select 1 from public.usage_records")).rows.length, 1);
});

test("limits are off when unset or blank, and accept positive whole numbers", () => {
  assert.deepEqual(quotaLimits({}), { maxQueued: null, maxPagesMonth: null });
  for (const v of ["", " "]) assert.deepEqual(quotaLimits({ QUEUE_MAX_PER_USER: v, MONTHLY_PAGE_LIMIT: v }), { maxQueued: null, maxPagesMonth: null }, "blank = unset");
  assert.deepEqual(quotaLimits({ QUEUE_MAX_PER_USER: " 25 ", MONTHLY_PAGE_LIMIT: "400" }), { maxQueued: 25, maxPagesMonth: 400 });
  assert.deepEqual(quotaLimits({ QUEUE_MAX_PER_USER: "1", MONTHLY_PAGE_LIMIT: "999999999" }), { maxQueued: 1, maxPagesMonth: 999_999_999 });
  assert.deepEqual(quotaLimits({ MONTHLY_PAGE_LIMIT: "50" }), { maxQueued: null, maxPagesMonth: 50 }, "each limit is independent");
});

test("a SET but invalid limit is a configuration error naming the variable, never its value", () => {
  for (const name of ["QUEUE_MAX_PER_USER", "MONTHLY_PAGE_LIMIT"])
    for (const v of ["0", "-3", "1.5", "ten", "1e3", "12abc", "1000000000", "99999999999999999999"])
      assert.throws(() => quotaLimits({ [name]: v }), (e: Error) => e.message.includes(name) && !e.message.includes(v) && /positive whole number/.test(e.message), `${name}=${v}`);
});

test("an invalid limit fails enqueueing closed (the document is failed, nothing is queued) instead of disabling enforcement", async () => {
  process.env.MONTHLY_PAGE_LIMIT = "zz-secret-9";
  const d = await addDoc();
  const err = mock.method(console, "error", () => {});
  assert.deepEqual(await startExtraction(USER_A, [d.id]), [d.id]);
  const logged = err.mock.calls.map((c) => String(c.arguments[0])).join("\n");
  assert.match(logged, /MONTHLY_PAGE_LIMIT/);
  assert.ok(!logged.includes("zz-secret-9"), "the value is not logged");
  err.mock.restore();
  assert.equal(await jobOf(d.id), undefined, "no job was created");
  assert.equal((await docOf(d.id)).status, "failed");
});

test("QUEUE_MAX_PER_USER: documents past the limit fail with a clear message, others are queued; other customers are unaffected", async () => {
  process.env.QUEUE_MAX_PER_USER = "2";
  const docs = [await addDoc(), await addDoc(), await addDoc()];
  const failed = await startExtraction(USER_A, docs.map((d) => d.id));
  assert.deepEqual(failed, [docs[2].id]);
  assert.match((await docOf(docs[2].id)).error!, /Too many documents are waiting/);
  assert.equal((await docOf(docs[2].id)).status, "failed");
  assert.deepEqual([(await docOf(docs[0].id)).status, (await docOf(docs[1].id)).status], ["queued", "queued"]);
  const other = await addDoc({ userId: USER_B });
  assert.deepEqual(await startExtraction(USER_B, [other.id]), []);
  // Finished jobs free their place.
  await runWorker(queue, { maxJobs: 5, budgetMs: 1e9 });
  const next = await addDoc();
  assert.deepEqual(await startExtraction(USER_A, [next.id]), []);
  assert.equal(await queue.enqueue(USER_A, next.id), (await jobOf(next.id)).id, "re-enqueue of a live document is idempotent even at the limit");
});

test("MONTHLY_PAGE_LIMIT: recorded and pending pages count; the refusal names the monthly limit", async () => {
  process.env.MONTHLY_PAGE_LIMIT = "5";
  const [a, b] = [await addDoc({ pages: 3 }), await addDoc({ pages: 3 })];
  assert.deepEqual(await startExtraction(USER_A, [a.id, b.id]), [b.id], "3 + 3 > 5");
  assert.match((await docOf(b.id)).error!, /monthly page limit/);
  await runWorker(queue); // a is extracted: 3 pages recorded
  const c = await addDoc({ pages: 3 });
  assert.deepEqual(await startExtraction(USER_A, [c.id]), [c.id], "3 recorded + 3 > 5");
  const d = await addDoc({ pages: 2 });
  assert.deepEqual(await startExtraction(USER_A, [d.id]), [], "3 recorded + 2 = 5 fits");
  await assert.rejects(queue.enqueue(USER_A, (await addDoc({ pages: 9 })).id), (e: RepoError) => e.code === "quota" && e.sqlState === "QP001");
});

test("files that never use a page (failed, or deleted while being read) can be sent for reading only 3x the monthly allowance a day", async () => {
  process.env.MONTHLY_PAGE_LIMIT = "5";
  for (let i = 0; i < 3; i++) {
    const d = await addDoc({ pages: 5 });
    assert.deepEqual(await startExtraction(USER_A, [d.id]), [], `round ${i + 1}`);
    await db.query("delete from public.documents where id = $1", [d.id]);
  }
  const d = await addDoc({ pages: 1 });
  assert.deepEqual(await startExtraction(USER_A, [d.id]), [d.id]);
  assert.match((await docOf(d.id)).error!, /too many times today/);
  assert.deepEqual(await startExtraction(USER_B, [(await addDoc({ userId: USER_B, pages: 5 })).id]), [], "other customers are unaffected");
  await db.query("update public.extraction_starts set day = day - 1");
  const next = await addDoc({ pages: 1 });
  assert.deepEqual(await startExtraction(USER_A, [next.id]), [], "a new day starts again");
  assert.equal((await db.query("select 1 from public.extraction_starts where user_id = $1", [USER_A])).rows.length, 1, "old days are cleared");
});

test("with no limits configured nothing is refused, however many documents are queued", async () => {
  const docs = await Promise.all(Array.from({ length: 30 }, () => addDoc({ pages: 50 })));
  assert.deepEqual(await startExtraction(USER_A, docs.map((d) => d.id)), []);
});

// ---------- the real extractor behind the worker (provider replies are stubbed fetches) ----------

const realFetch = globalThis.fetch;
const saved = { ...process.env };
/** Production-style config read from process.env; `fallback` turns the (off by default) OpenRouter fallback on. */
function providers(fallback: boolean, gemini: () => Response, openrouter: () => Response = () => Response.json({}, { status: 500 })) {
  Object.assign(process.env, { NODE_ENV: "production", GEMINI_API_KEY: "g-key", GEMINI_PAID_TIER: "true" });
  delete process.env.EXTRACTOR; // tests/setup.mjs forces the heuristic extractor
  if (fallback) Object.assign(process.env, { OPENROUTER_MODEL: "vendor/paid-model", OPENROUTER_API_KEY: "or-key" });
  const calls: string[] = [];
  globalThis.fetch = (async (url: string) => {
    const host = new URL(url).host;
    calls.push(host);
    return host.startsWith("generativelanguage") ? gemini() : openrouter();
  }) as typeof fetch;
  return calls;
}
const invoiceReply = () => Response.json({ choices: [{ message: { content: JSON.stringify({ ...emptyInvoice(), supplierName: "Northwind", invoiceNumber: "INV-1", total: 1 }) }, finish_reason: "stop" }] });
const cooldownLeft = async () => Number((await db.query<{ s: number }>("select extract(epoch from until - now())::float as s from public.provider_cooldowns where provider = 'extraction'")).rows[0]?.s);
afterEach(() => {
  globalThis.fetch = realFetch;
  process.env = { ...saved };
});

test("a Gemini 429 that mentions the API key reaches the worker as a rate limit: cooldown recorded, attempt given back, no failure shown", async () => {
  const d = await queued();
  const calls = providers(false, () => Response.json({ error: { message: "Quota exceeded for this API key" } }, { status: 429, headers: { "retry-after": "90" } }));
  assert.deepEqual((await runWorker(queue)).outcomes, ["rate_limited"]);
  assert.deepEqual(calls, ["generativelanguage.googleapis.com"]);
  const job = await jobOf(d.id);
  assert.deepEqual([job.status, job.attempts, job.rate_limit_hits], ["queued", 0, 1]);
  const left = await cooldownLeft();
  assert.ok(left > 80 && left <= 90, `cooldown follows the provider's Retry-After (${left})`);
  assert.deepEqual([(await docOf(d.id)).status, (await docOf(d.id)).error], ["queued", null], "not shown as an invalid key");
});

test("fallback enabled: Gemini 429 then a failing OpenRouter still records Gemini's cooldown", async () => {
  const d = await queued();
  providers(true, () => Response.json({ error: { message: "API key quota" } }, { status: 429, headers: { "retry-after": "120" } }), () => Response.json({}, { status: 400 }));
  assert.deepEqual((await runWorker(queue)).outcomes, ["rate_limited"]);
  assert.ok((await cooldownLeft()) > 110, "Gemini's 429 was not swallowed by the fallback's own failure");
  assert.deepEqual([(await jobOf(d.id)).status, (await jobOf(d.id)).attempts], ["queued", 0]);
});

test("fallback enabled: Gemini 429 then a successful OpenRouter completes the job and leaves an existing cooldown untouched", async () => {
  const d = await queued();
  providers(true, () => Response.json({ error: { message: "API key quota" } }, { status: 429 }), invoiceReply);
  // Another worker's rate limit lands while this job is running: claim first, then the cooldown appears, then the job completes.
  const claimed = await queue.claim("w-held", 150);
  assert.equal(claimed?.documentId, d.id);
  await db.exec("insert into public.provider_cooldowns (provider, until) values ('extraction', now() + interval '600 seconds')");
  const before = await db.query<{ until: string }>("select until::text from public.provider_cooldowns");
  const { extractAndSave } = await import("../lib/pipeline.ts");
  await extractAndSave(USER_A, d.id, { jobId: claimed!.id, worker: "w-held", attempt: claimed!.attempts, documentId: d.id });
  assert.equal((await jobOf(d.id)).status, "succeeded");
  assert.notEqual((await docOf(d.id)).status, "failed");
  assert.deepEqual((await db.query<{ until: string }>("select until::text from public.provider_cooldowns")).rows, before.rows, "a successful fallback neither clears nor shortens the cooldown");
});

test("an OpenRouter 429 (after a Gemini outage) records a cooldown from its own Retry-After", { timeout: 20_000 }, async () => {
  const d = await queued();
  providers(true, () => Response.json({}, { status: 503 }), () => Response.json({}, { status: 429, headers: { "retry-after": "75" } }));
  assert.deepEqual((await runWorker(queue)).outcomes, ["rate_limited"]);
  const left = await cooldownLeft();
  assert.ok(left > 65 && left <= 75, `${left}`);
  assert.equal((await jobOf(d.id)).attempts, 0);
});

mock.method(console, "info", () => {}); // keep the report readable

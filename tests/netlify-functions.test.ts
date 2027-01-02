// Netlify worker and dispatcher handlers (netlify/*.ts) and the upload trigger, on the real queue RPCs (PGlite, all
// migrations, tests/postgrest.ts as service_role). Worker runs use the real runWorker and heuristic extractor; only the
// clock, the trigger's fetch and (where named) files.get are faked. No network. PGlite has one connection, so
// "concurrent" means interleaved awaits: this proves the handlers' logic against the SQL, not real lock contention.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { before, beforeEach, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import * as docsRoute from "../app/api/documents/route.ts";
import { savePdf } from "../lib/db.ts";
import { slots, triggerWorkers, WORKER_PATH, workerUrl } from "../lib/dispatch.ts";
import { files } from "../lib/files.ts";
import { jobs, startExtraction } from "../lib/jobs.ts";
import { createJobQueue, queueStats } from "../lib/queue.ts";
import { RepoError } from "../lib/repo/errors.ts";
import { repo } from "../lib/repo/index.ts";
import { createSupabaseRepo } from "../lib/repo/supabase.ts";
import type { Doc } from "../lib/schema.ts";
import { runWorker, type WorkerOptions } from "../lib/worker.ts";
import dispatchHandler, { deps as dispatchDeps } from "../netlify/dispatch.ts";
import workerHandler, { deps as workerDeps, FINISH_MARGIN_MS, INVOCATION_MS } from "../netlify/worker.ts";
import { givePlan, migrate } from "./pglite.ts";
import { pgrest } from "./postgrest.ts";
import { signInAs, USER_A, USER_B } from "./supabase-server-stub.mjs";
import { MAX_ACTIVE_WORKERS } from "../lib/dispatch.ts";

const SAMPLE = fs.readFileSync("samples/sample-invoice.pdf");
const SECRET = "netlify-test-secret-0123456789abcdef";
const SITE = "https://site.invalid";
const MIN = 60_000;
const db = new PGlite();
let dbCalls = 0;
const client = () => (dbCalls++, pgrest(db));
const queue = createJobQueue(client);
Object.assign(repo, createSupabaseRepo(client));
jobs.queue = queue;
const fast = { heartbeatMs: 20, leaseSeconds: 30 };

// The handlers' real defaults, except the clock and a counted, PGlite-backed load.
let loads = 0;
let clock: number[] = []; // successive deps.now() readings; the last repeats
const readClock = () => (clock.length > 1 ? clock.shift()! : clock[0] ?? 0);
let runClock: (() => number) | undefined;
let lastOptions: WorkerOptions | undefined;
let triggered: number[] = [];
let triggerImpl: (n: number) => Promise<number> = async (n) => n;

before(async () => {
  await migrate(db);
  await db.query("insert into auth.users (id) values ($1), ($2)", [USER_A, USER_B]);
  await givePlan(db, [USER_A, USER_B]); // these tests are about the queue, not plan limits
});
beforeEach(async () => {
  await db.exec("delete from public.documents; delete from public.provider_cooldowns;");
  signInAs(USER_A);
  Object.assign(process.env, { EXTRACTION_WORKER_SECRET: SECRET, DATA_STORE: "supabase", SUPABASE_SERVICE_ROLE_KEY: "sb_secret_test", NEXT_PUBLIC_SITE_URL: SITE });
  [dbCalls, loads, clock, runClock, lastOptions, triggered] = [0, 0, [0], undefined, undefined, []];
  triggerImpl = async (n) => n;
  const stats = () => queueStats(client);
  workerDeps.load = async () => (loads++, { run: (o) => ((lastOptions = o), runWorker(queue, { ...o, ...fast, ...(runClock && { now: runClock }) })), stats });
  dispatchDeps.load = async () => (loads++, { stats });
  dispatchDeps.recheck = async () => 0; // tests/payment-recheck.test.ts
  dispatchDeps.sweep = async () => 0; // retention has its own tests (tests/retention.test.ts)
  workerDeps.trigger = dispatchDeps.trigger = jobs.trigger = (n) => (triggered.push(n), triggerImpl(n));
  workerDeps.now = readClock;
});

async function addDoc(userId = USER_A): Promise<Doc> {
  const at = new Date().toISOString();
  const d: Doc = { id: randomUUID(), userId, fileName: "a.pdf", size: 1, pages: 1, status: "queued", extractor: null, error: null, invoice: null, issues: [], quality: { kind: "digital", scannedPages: [], warnings: [], acknowledgedAt: null }, createdAt: at, updatedAt: at };
  savePdf(d.id, SAMPLE);
  await repo.insertDocument(d);
  return d;
}
async function enqueued(userId = USER_A) {
  const d = await addDoc(userId);
  assert.ok(await queue.enqueue(userId, d.id));
  await new Promise((r) => setTimeout(r, 5)); // a job queued this very millisecond is not due yet
  return d;
}
type JobRow = { id: string; status: string; attempts: number };
const jobOf = async (docId: string) => (await db.query<JobRow>("select id, status, attempts from public.extraction_jobs where document_id = $1", [docId])).rows[0];
const docStatus = async (d: Doc) => (await repo.getDocument(d.userId, d.id))!.status;
const call = (auth?: string, init: RequestInit & { url?: string } = {}) =>
  workerHandler(new Request(init.url ?? `${SITE}/worker/extraction`, { method: "POST", ...init, headers: { ...(auth && { authorization: auth }), ...(init.headers as object) } }));
const body = async (r: Response) => r.json() as Promise<{ claimed: number; outcomes: string[]; chained: number }>;

// 1, 2
test("a missing, wrong, short-secret or non-POST call is rejected before any load, config read or database access", async () => {
  await enqueued();
  dbCalls = 0;
  const cases: [string | undefined, RequestInit?][] = [[undefined], ["Bearer wrong"], [`Bearer ${SECRET}x`], [SECRET], [`Bearer ${SECRET}`, { method: "GET" }]];
  for (const [auth, init] of cases) assert.equal((await call(auth, init)).status, 401, String(auth));
  process.env.EXTRACTION_WORKER_SECRET = "short";
  assert.equal((await call("Bearer short")).status, 401, "a secret under 32 characters never authorizes");
  delete process.env.EXTRACTION_WORKER_SECRET;
  assert.equal((await call("Bearer ")).status, 401, "unset secret");
  assert.equal(loads, 0);
  assert.equal(dbCalls, 0);
  assert.equal(await (await call(undefined)).text(), "", "no diagnostic body");
});

test("a valid secret runs the existing worker core: the job is claimed, extracted and saved", async () => {
  const d = await enqueued();
  const r = await call(`Bearer ${SECRET}`);
  assert.equal(r.status, 200);
  assert.deepEqual(await body(r), { claimed: 1, outcomes: ["completed"], chained: 0 });
  assert.equal(await docStatus(d), "needs_review");
  assert.equal((await jobOf(d.id)).status, "succeeded");
});

test("invalid production configuration stops the worker and dispatcher before any database access", async () => {
  for (const unset of ["DATA_STORE", "SUPABASE_SERVICE_ROLE_KEY", "NEXT_PUBLIC_SITE_URL"]) {
    const saved = process.env[unset];
    process.env[unset] = unset === "DATA_STORE" ? "json" : "";
    assert.equal((await call(`Bearer ${SECRET}`)).status, 500, unset);
    assert.equal((await dispatchHandler()).status, 500, unset);
    process.env[unset] = saved;
  }
  assert.equal(loads, 0);
  assert.equal(dbCalls, 0);
});

// Error propagation. Netlify documents a retry (1 min, then 2 min) for a background invocation that "returns an
// error"; these tests check only what the handler throws or returns, not the platform's retry itself.
test("only a temporary database failure is thrown (retryable); other run failures and rejected calls are returned", async () => {
  const fail = (e: unknown) => (workerDeps.load = async () => ({ run: async () => { throw e; }, stats: async () => ({ active: 0, due: 0 }) }));
  for (const code of ["unavailable", "conflict"] as const) {
    fail(new RepoError(code, "claim_extraction_job"));
    await assert.rejects(call(`Bearer ${SECRET}`), (e: Error) => e.message === `worker run failed: ${code}`, code);
  }
  for (const e of [new RepoError("validation", "claim_extraction_job"), new RepoError("config", "claim_extraction_job"), new Error("boom")]) {
    fail(e);
    assert.equal((await call(`Bearer ${SECRET}`)).status, 500, e.message);
  }
  workerDeps.load = async () => { throw new Error("module failed to load"); };
  assert.equal((await call(`Bearer ${SECRET}`)).status, 500);
  assert.equal((await call("Bearer wrong")).status, 401, "unauthorized: returned, never thrown");
  assert.deepEqual(triggered, [], "a failed run never chains");
});

test("the Netlify entries: worker is a POST-only background function on /worker/extraction with a per-IP limit; dispatcher is scheduled only", async () => {
  // The config literal exactly as Netlify reads it from the entry file (the bundle re-export is stripped: it may not be built).
  const entry = async (name: string) => {
    const src = fs.readFileSync(`netlify/functions/${name}.mjs`, "utf8");
    assert.match(src, new RegExp(`^export \\{ default \\} from "\\.\\./build/${name}\\.mjs";$`, "m"), name);
    return (await import(`data:text/javascript,${encodeURIComponent(src.replace(/^export \{ default \} from .*$/m, ""))}`)).config;
  };
  assert.deepEqual(fs.readdirSync("netlify/functions").sort(), ["extraction-dispatch.mjs", "extraction-worker.mjs"], "no other function or route");
  assert.deepEqual(await entry("extraction-worker"), {
    background: true, path: WORKER_PATH, method: "POST",
    rateLimit: { windowLimit: 30, windowSize: 60, aggregateBy: ["ip", "domain"] },
  });
  assert.deepEqual(await entry("extraction-dispatch"), { schedule: "*/5 * * * *" }, "no path: no public URL");
});

// 3
test("an empty queue is a normal, successful run that starts nothing", async () => {
  const r = await call(`Bearer ${SECRET}`);
  assert.equal(r.status, 200);
  assert.deepEqual(await body(r), { claimed: 0, outcomes: [], chained: 0 });
  assert.deepEqual(triggered, []);
});

// 4
test("no job is claimed when the invocation has less than a whole job's time left", async () => {
  const d = await enqueued();
  clock = [0, 5 * MIN]; // 5 min already gone (cold start, slow load): 15 - 1 - 5 = 9 min < 10 min per job
  assert.deepEqual(await body(await call(`Bearer ${SECRET}`)), { claimed: 0, outcomes: [], chained: 0 });
  const j = await jobOf(d.id);
  assert.deepEqual([j.status, j.attempts], ["queued", 0], "untouched: no attempt spent");
});

// 5
test("the budget handed to the worker stays inside Netlify's 15 minutes; a second job starts only if it still fits", async () => {
  const [a, b] = [await enqueued(), await enqueued()];
  let t = 0;
  runClock = () => t;
  const realGet = files.get.bind(files);
  files.get = async (u, id) => ((t += 5 * MIN), realGet(u, id)); // every job "takes" 5 minutes
  try {
    const out = await body(await call(`Bearer ${SECRET}`));
    assert.equal(lastOptions!.budgetMs, INVOCATION_MS - FINISH_MARGIN_MS);
    assert.ok(lastOptions!.budgetMs! <= 14 * MIN);
    assert.equal(out.claimed, 1, "after 5 min, 9 min left < 10 min: the second job is left for the next run");
    assert.deepEqual(triggered, [1], "and one chained run is started for it");
    assert.deepEqual([(await jobOf(a.id)).status, (await jobOf(b.id)).status].sort(), ["queued", "succeeded"]);
  } finally {
    files.get = realGet;
  }
});

// 6
test("a worker run never claims past the database's live-lease cap", async () => {
  for (let i = 0; i < MAX_ACTIVE_WORKERS; i++) await enqueued(i % 2 ? USER_B : USER_A);
  const third = await enqueued(USER_A);
  for (let i = 0; i < MAX_ACTIVE_WORKERS; i++) assert.ok(await queue.claim(`other-${i}`, 120));
  assert.deepEqual(await body(await call(`Bearer ${SECRET}`)), { claimed: 0, outcomes: [], chained: 0 });
  assert.equal((await jobOf(third.id)).status, "queued");
  assert.deepEqual(triggered, [], "no chain from a run that claimed nothing");
});

// 7
for (const breakIt of ["trigger", "stats"] as const)
  test(`a completed job stays completed when the self-chain's ${breakIt === "trigger" ? "request" : "queue read"} fails`, async () => {
    const [d] = [await enqueued(), await enqueued()];
    if (breakIt === "trigger") triggerImpl = async () => { throw new Error("network down"); };
    else {
      const load = workerDeps.load;
      workerDeps.load = async () => ({ ...(await load()), stats: async () => { throw new Error("db down"); } });
    }
    let t = 0;
    runClock = () => (t += 6 * MIN); // only one job fits, so a chain is attempted
    const r = await call(`Bearer ${SECRET}`);
    assert.equal(r.status, 200);
    const out = await body(r);
    assert.deepEqual([out.claimed, out.outcomes, out.chained], [1, ["completed"], 0]);
    assert.equal((await jobOf(d.id)).status, "succeeded");
    assert.equal(await docStatus(d), "needs_review");
  });

// 8
test("the self-chain URL comes from NEXT_PUBLIC_SITE_URL only, never the request's Host or URL", async () => {
  await enqueued();
  await enqueued();
  const seen: { url: string; auth: string | null; redirect?: string }[] = [];
  const fakeFetch = (async (url: string, init: RequestInit) => {
    seen.push({ url, auth: new Headers(init.headers).get("authorization"), redirect: init.redirect });
    return new Response(null, { status: 202 });
  }) as unknown as typeof fetch;
  workerDeps.trigger = (n) => triggerWorkers(n, { fetch: fakeFetch });
  let t = 0;
  runClock = () => (t += 6 * MIN);
  const out = await body(await call(`Bearer ${SECRET}`, { url: "https://evil.example/worker/extraction", headers: { host: "evil.example", "x-forwarded-host": "evil.example" } }));
  assert.equal(out.chained, 1);
  assert.deepEqual(seen, [{ url: `${SITE}/worker/extraction`, auth: `Bearer ${SECRET}`, redirect: "error" }]);

  assert.equal(workerUrl("http://evil.example"), null, "plain http only for localhost");
  assert.equal(workerUrl("not a url"), null);
  assert.equal(workerUrl(""), null, "unset");
  assert.equal(workerUrl("https://site.invalid/some/path?q=1"), `${SITE}/worker/extraction`, "origin only");
});

test("triggerWorkers is bounded and never throws: timeouts, errors, non-202 and missing configuration all count as not started", async () => {
  const hang = ((_u: string, init: RequestInit) => new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)))) as unknown as typeof fetch;
  const t0 = Date.now();
  assert.equal(await triggerWorkers(2, { fetch: hang, timeoutMs: 50 }), 0);
  assert.ok(Date.now() - t0 < 2_000, "both requests time out together");
  assert.equal(await triggerWorkers(1, { fetch: (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch }), 0);
  assert.equal(await triggerWorkers(1, { fetch: (async () => new Response("nope", { status: 404 })) as unknown as typeof fetch }), 0);
  let calls = 0;
  const count = (async () => (calls++, new Response(null, { status: 202 }))) as unknown as typeof fetch;
  assert.equal(await triggerWorkers(1, { fetch: count, url: null }), 0);
  assert.equal(await triggerWorkers(1, { fetch: count, secret: "short" }), 0);
  assert.equal(await triggerWorkers(0, { fetch: count }), 0);
  assert.equal(calls, 0);
  assert.equal(await triggerWorkers(2, { fetch: count }), 2);
});

// 9, 10
test("the dispatcher starts runs only for due work and free lease slots", async () => {
  const start = async () => (triggered = [], await (await dispatchHandler()).json());
  assert.deepEqual(await start(), { active: 0, due: 0, started: 0 });
  assert.deepEqual(triggered, [], "no due work: no request at all");

  for (let i = 0; i < 4; i++) await enqueued(i % 2 ? USER_B : USER_A);
  assert.deepEqual(await start(), { active: 0, due: 4, started: 4 }, "only as many runs as there are bills");
  assert.ok(await queue.claim("held-1", 120));
  assert.deepEqual(await start(), { active: 1, due: 3, started: 3 });
  assert.ok(await queue.claim("held-2", 120));
  assert.deepEqual(await start(), { active: 2, due: 2, started: 2 });
  assert.equal(slots({ active: MAX_ACTIVE_WORKERS, due: 2 }), 0, "every slot leased: nothing started");
  assert.equal(slots({ active: MAX_ACTIVE_WORKERS + 1, due: 2 }), 0, "never negative");

  await db.exec("update public.extraction_jobs set run_after = now() + interval '1 minute' where status = 'queued'");
  await db.exec("update public.extraction_jobs set locked_until = now() - interval '1 second' where locked_by = 'held-2'");
  assert.deepEqual(await start(), { active: 1, due: 1, started: 1 }, "a retry not yet due is skipped; an expired lease is due");
});

test("the dispatcher re-checks payments every run, and a failure there never stops the rest", async () => {
  let swept = 0;
  dispatchDeps.sweep = async () => ++swept;
  dispatchDeps.recheck = async () => { throw new Error("razorpay down"); };
  await enqueued(USER_A);
  assert.deepEqual(await (await dispatchHandler()).json(), { active: 0, due: 1, started: 1 });
  assert.equal(swept, 1);
});

// 11
test("redundant dispatches and the extra runs they start never run a job twice or more than the cap at once", async () => {
  const ds = [await enqueued(USER_A), await enqueued(USER_A), await enqueued(USER_B)];
  const outs = await Promise.all([dispatchHandler(), dispatchHandler()]);
  assert.deepEqual(outs.map((r) => r.status), [200, 200]);
  const starts = triggered.reduce((a, b) => a + b, 0);
  assert.equal(starts, 6, "each overlapping dispatch saw the same snapshot");

  let live = 0;
  let peak = 0;
  const realGet = files.get.bind(files);
  files.get = async (u, id) => {
    peak = Math.max(peak, ++live);
    try {
      await new Promise((r) => setTimeout(r, 30));
      return await realGet(u, id);
    } finally {
      live--;
    }
  };
  try {
    const runs = await Promise.all(Array.from({ length: starts }, () => call(`Bearer ${SECRET}`).then(body)));
    assert.equal(runs.reduce((a, r) => a + r.claimed, 0), 3, "every job claimed exactly once");
    assert.ok(peak <= MAX_ACTIVE_WORKERS, `peak concurrent extractions ${peak}`);
    for (const d of ds) assert.deepEqual([(await jobOf(d.id)).status, (await jobOf(d.id)).attempts], ["succeeded", 1]);
  } finally {
    files.get = realGet;
  }
});

// 12
test("a failed or slow trigger never fails the upload or loses the durable job; a batch starts at most the capped number of runs", async () => {
  triggerImpl = async () => { throw new Error("trigger exploded"); };
  const fd = new FormData();
  fd.append("files", new File([new Uint8Array(SAMPLE)], "inv.pdf", { type: "application/pdf" }));
  const res = await docsRoute.POST(new Request("http://test.local/api/documents", { method: "POST", body: fd }));
  assert.equal(res.status, 201);
  const id = (await res.json()).results[0].id as string;
  assert.equal((await jobOf(id)).status, "queued", "the job is durable whatever the trigger did");
  assert.equal((await repo.getDocument(USER_A, id))!.status, "queued");
  assert.deepEqual(triggered, [1]);

  // the real trigger against a dead network (tests block fetch): still a successful enqueue
  jobs.trigger = (n) => triggerWorkers(n);
  const d = await addDoc();
  assert.deepEqual(await startExtraction(USER_A, [d.id]), []);
  assert.equal((await jobOf(d.id)).status, "queued");

  triggered = [];
  jobs.trigger = (n) => (triggered.push(n), Promise.resolve(n));
  const batch = await Promise.all(Array.from({ length: MAX_ACTIVE_WORKERS + 2 }, () => addDoc()));
  assert.deepEqual(await startExtraction(USER_A, batch.map((x) => x.id)), []);
  assert.deepEqual(triggered, [MAX_ACTIVE_WORKERS], "one capped trigger for the whole batch, after the jobs exist");

  triggered = [];
  const gone = randomUUID();
  assert.deepEqual(await startExtraction(USER_A, [gone]), [gone]);
  assert.deepEqual(triggered, [], "nothing enqueued: nothing triggered");
});

// 13
test("a crashed run's expired lease is counted as due by the dispatcher and recovered by the next worker run", async () => {
  const d = await enqueued();
  const crashed = await queue.claim("crashed-run", 120);
  assert.ok(crashed);
  await db.query("update public.extraction_jobs set locked_until = now() - interval '1 second' where id = $1", [crashed.id]);
  assert.deepEqual(await queueStats(client), { active: 0, due: 1 });
  assert.deepEqual(await (await dispatchHandler()).json(), { active: 0, due: 1, started: 1 });
  assert.deepEqual(await body(await call(`Bearer ${SECRET}`)), { claimed: 1, outcomes: ["completed"], chained: 0 });
  assert.deepEqual([(await jobOf(d.id)).status, (await jobOf(d.id)).attempts], ["succeeded", 2]);
});

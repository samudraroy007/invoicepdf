// Phase B on a REAL PostgreSQL (local throwaway server only, see tests/pg/target.ts): the queue functions of
// 20261128000000_durable_extraction_jobs.sql with several independent connections. PGlite has one connection, so these
// are the only tests of row-lock contention, SKIP LOCKED and lock order. Skipped unless PHASEB_PG_URL is set.
//
// Races are controlled, not timed: a "holder" connection keeps a row lock in an open transaction, the contenders are
// started and we wait until the server reports them blocked on a lock (pg_stat_activity), then the holder lets go.
// Where the order of the woken contenders is up to PostgreSQL, the assertions are the invariants that hold for both.
// Each test starts from an empty documents table (jobs, invoices and line items go by cascade). The first test run
// resets and migrates phaseb_test (this is the only place reset() is called).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import type { Client } from "pg";
import { docToRows } from "../../lib/repo/mappers.ts";
import { emptyInvoice, type Doc } from "../../lib/schema.ts";
import { USER_A, USER_B } from "../supabase-server-stub.mjs";

const USER_C = "cccccccc-0000-4000-8000-000000000003";
import { asService, asUser, beginService, closeAll, connect, enabled, migrate, reset } from "./pgreal.ts";

type Conn = { c: Client; pid: number };
type Tx = Awaited<ReturnType<typeof beginService>>;

let admin: Conn; // plain (superuser) connection for fixtures, assertions and lock-wait polling; never runs the code under test
let mine: Conn[] = [];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Starts work in the background without an unhandled rejection if the test fails before awaiting it. */
const bg = <T>(p: Promise<T>) => (p.catch(() => {}), p);

async function open(): Promise<Conn> {
  const c = await connect();
  await c.query("set lock_timeout = '20s'"); // a bug fails the test instead of hanging it
  const pid = (await c.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0].pid;
  const conn = { c, pid };
  mine.push(conn);
  return conn;
}

/** Waits (polling the server, bounded) until that backend is waiting for a lock. */
async function waitBlocked(who: Conn) {
  for (let i = 0; i < 500; i++) {
    const { rowCount } = await admin.c.query("select 1 from pg_stat_activity where pid = $1 and wait_event_type = 'Lock'", [who.pid]);
    if (rowCount) return;
    await sleep(20);
  }
  throw new Error("expected a connection to be blocked on a lock, but it never was");
}

const rows = async <T>(sql: string, params: unknown[] = []) => (await admin.c.query(sql, params)).rows as T[];
const one = async <T>(sql: string, params: unknown[] = []) => (await rows<T>(sql, params))[0];
const num = async (sql: string, id: string) => (await one<{ n: number }>(sql, [id])).n;
const invoices = (d: string) => num("select count(*)::int as n from public.invoices where document_id = $1", d);
const lineItems = (d: string) => num("select count(*)::int as n from public.invoice_line_items li join public.invoices i on i.id = li.invoice_id where i.document_id = $1", d);
const jobCount = (d: string) => num("select count(*)::int as n from public.extraction_jobs where document_id = $1", d);
const docCount = (d: string) => num("select count(*)::int as n from public.documents where id = $1", d);
const jobOf = (d: string) => one<{ id: string; status: string; attempts: number; locked_by: string | null; last_error: string | null }>("select * from public.extraction_jobs where document_id = $1", [d]);
const docOf = async (d: string) => {
  const r = await one<{ status: string; version: string; error: string | null }>("select status, version, error from public.documents where id = $1", [d]);
  return { status: r.status, version: Number(r.version), error: r.error };
};
const invoiceNumber = async (d: string) => (await one<{ n: string }>("select invoice_number as n from public.invoices where document_id = $1", [d]))?.n;
const expire = (jobId: string) => admin.c.query("update public.extraction_jobs set locked_until = now() - interval '1 second' where id = $1", [jobId]);

async function addDoc(status = "queued", user = USER_A) {
  const id = randomUUID();
  await admin.c.query(
    "insert into public.documents (id, user_id, kind, file_name, storage_path, size_bytes, pages, status) values ($1, $2, 'invoice', 'a.pdf', $3, 1, 1, $4)",
    [id, user, `${user}/${id}.pdf`, status]);
  return id;
}

type Job = { id: string; user_id: string; document_id: string; attempts: number };
const enqueue = async (w: Conn, doc: string, user = USER_A) =>
  (await asService<{ id: string | null }>(w.c, "select public.enqueue_extraction_job($1, $2) as id", [user, doc])).rows[0].id;
const claim = async (w: Conn, worker: string) =>
  (await asService<Job>(w.c, "select * from public.claim_extraction_job($1, 'invoice', 150)", [worker])).rows[0] ?? null;
const fail = async (w: Conn, job: string, worker: string, attempt: number, retry = false) =>
  (await asService<{ r: string }>(w.c, "select public.fail_extraction_job($1, $2, $3, $4, 0, 'x', 'Failed.') as r", [job, worker, attempt, retry])).rows[0].r;
const renew = async (w: Conn, job: string, worker: string, attempt: number) =>
  (await asService<{ r: boolean }>(w.c, "select public.renew_extraction_lease($1, $2, $3, 150) as r", [job, worker, attempt])).rows[0].r;

/** Enqueues and claims one document's job as `worker` on `w`; returns the doc id, job and the document's version. */
async function claimed(w: Conn, worker = "w1", user = USER_A) {
  const doc = await addDoc("queued", user);
  assert.ok(await enqueue(w, doc, user));
  const job = (await claim(w, worker))!;
  assert.equal(job.document_id, doc, "the only due job is this document's");
  return { doc, job, version: (await docOf(doc)).version };
}

// complete_extraction_job with a valid result (docToRows output, as the repository sends it); `edit` can break it.
const COMPLETE = "select * from public.complete_extraction_job($1, $2, $3, $4, $5, $6, 'needs_review', 'heuristic', null, '[]', $7, $8, $9)";
type CompleteArgs = { job: string; doc: string; version: number; worker?: string; attempt?: number; user?: string; number?: string; edit?: (r: ReturnType<typeof docToRows>) => void };
function completeParams(a: CompleteArgs) {
  const at = new Date().toISOString();
  const invoice = { ...emptyInvoice(), invoiceNumber: a.number ?? "INV-1", total: 10, lineItems: [{ description: "x", sku: null, quantity: 1, unit: null, unitPrice: 10, discount: null, taxRate: null, taxAmount: null, lineTotal: 10, sourcePage: 1 }] };
  const d: Doc = { id: a.doc, userId: a.user ?? USER_A, fileName: "a.pdf", size: 1, pages: 1, status: "needs_review", extractor: "heuristic", error: null, invoice, issues: [], quality: { kind: "digital", scannedPages: [], warnings: [], acknowledgedAt: null }, review: { reviewedAt: null, corrections: [] }, createdAt: at, updatedAt: at };
  const r = docToRows(d);
  a.edit?.(r);
  return [a.job, a.worker ?? "w1", a.attempt ?? 1, a.user ?? USER_A, a.doc, a.version, JSON.stringify(r.document.quality), JSON.stringify(r.invoice), JSON.stringify(r.lineItems)];
}
type Outcome = { outcome: string; current_version: string | null };
const complete = async (w: Conn, a: CompleteArgs) => (await asService<Outcome>(w.c, COMPLETE, completeParams(a))).rows[0];
const completeIn = async (tx: Tx, a: CompleteArgs) => (await tx.query<Outcome>(COMPLETE, completeParams(a))).rows[0];

/** A transaction that holds the document's row lock until released. */
async function holdDoc(w: Conn, doc: string) {
  const tx = await beginService(w.c);
  await tx.query("select 1 from public.documents where id = $1 for update", [doc]);
  return tx;
}

// ---------- fair scheduling helpers ----------
const finish = (id: string) => admin.c.query("update public.extraction_jobs set status = 'succeeded', locked_by = null, locked_until = null, finished_at = now() where id = $1", [id]);
const active = async () => (await one<{ n: number }>("select count(*)::int as n from public.extraction_jobs where status = 'running' and locked_until > now()")).n;
/** Adds n queued documents for `user` and enqueues each, oldest first; returns their document and job ids. */
async function feed(w: Conn, user: string, n: number) {
  const docs: string[] = [], jobs: string[] = [];
  for (let i = 0; i < n; i++) {
    docs.push(await addDoc("queued", user));
    jobs.push((await enqueue(w, docs[i], user))!);
  }
  return { docs, jobs };
}
// Timestamps as UTC text with microseconds: sortable as strings, and no loss through a JS Date (milliseconds).
const stamps = (id: string) => one<{ last: string | null; started: string | null; attempts: number }>(
  `select to_char(last_claimed_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') as last,
          to_char(started_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') as started, attempts
     from public.extraction_jobs where id = $1`, [id]);

describe("Phase B on real PostgreSQL (127.0.0.1:54329/phaseb_test)", { skip: !enabled, timeout: 300_000 }, () => {
  before(async () => {
    try {
      admin = { c: await connect(), pid: 0 };
      admin.pid = (await admin.c.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0].pid;
      await reset(admin.c);
      await migrate(admin.c);
      await admin.c.query("insert into auth.users (id) values ($1), ($2), ($3)", [USER_A, USER_B, USER_C]);
    } catch (e) {
      await closeAll();
      throw e;
    }
  });
  beforeEach(() => admin.c.query("delete from public.documents"));
  afterEach(async () => {
    // Free anything still holding or waiting on a lock, then close every connection this test opened.
    await admin.c.query("select pg_terminate_backend(pid) from pg_stat_activity where application_name = 'phaseb-test' and datname = 'phaseb_test' and pid <> pg_backend_pid()");
    await Promise.all(mine.map((m) => m.c.end().catch(() => {})));
    mine = [];
  });
  after(closeAll);

  // 1 ---------------------------------------------------------------------------------------------------------------
  test("1. concurrent claims: eight connections never claim the same job", { timeout: 60_000 }, async () => {
    const ws = await Promise.all(Array.from({ length: 8 }, open));
    const docs: string[] = [];
    for (let i = 0; i < 8; i++) {
      docs.push(await addDoc());
      assert.ok(await enqueue(ws[0], docs[i]));
    }
    const got = (await Promise.all(ws.map((w, i) => claim(w, `w${i}`)))).filter((j): j is Job => j !== null);
    assert.equal(new Set(got.map((j) => j.id)).size, got.length, "no job was handed to two connections");
    assert.equal(got.length, 2, "eight simultaneous claims, eight due jobs: exactly the cap of two is leased");
    for (const j of got) assert.equal(j.attempts, 1);
    // Finish those, then drain the rest one at a time (each finished before the next claim, so the cap never blocks).
    const succeed = (id: string) => admin.c.query("update public.extraction_jobs set status = 'succeeded', locked_by = null, locked_until = null, finished_at = now() where id = $1", [id]);
    for (const j of got) await succeed(j.id);
    for (let j = await claim(ws[0], "drain"); j; j = await claim(ws[0], "drain")) {
      got.push(j);
      await succeed(j.id);
    }
    assert.equal(got.length, 8, "every job was claimed");
    assert.equal(new Set(got.map((j) => j.id)).size, 8, "each exactly once");
    for (const d of docs) {
      const job = await jobOf(d);
      assert.deepEqual([job.status, job.attempts], ["succeeded", 1]);
      assert.equal((await docOf(d)).status, "processing");
    }
  });

  // 2 ---------------------------------------------------------------------------------------------------------------
  test("2. SKIP LOCKED: a locked document or job row never blocks another eligible job", { timeout: 60_000 }, async () => {
    const [h, w] = [await open(), await open()];
    const [d1, d2] = [await addDoc(), await addDoc()];
    const j1 = await enqueue(h, d1); // enqueued first, so it is the claim's first candidate
    const j2 = await enqueue(h, d2);

    // The first candidate's document is locked: the claim moves on to the second job instead of waiting.
    const lock = await holdDoc(h, d1);
    assert.equal((await claim(w, "w1"))?.id, j2);
    assert.deepEqual([(await jobOf(d1)).status, (await jobOf(d1)).attempts], ["queued", 0], "the locked one was left alone");
    await lock.rollback();

    // Its job row is locked instead: nothing else is eligible, so the claim returns nothing and does not wait.
    const lockJob = await beginService(h.c);
    await lockJob.query("select 1 from public.extraction_jobs where id = $1 for update", [j1]);
    assert.equal(await claim(w, "w1"), null);
    await lockJob.rollback();

    assert.equal((await claim(w, "w1"))?.id, j1, "claimable as soon as the lock is gone");
  });

  // 3 ---------------------------------------------------------------------------------------------------------------
  test("3. duplicate enqueue: ten connections at once produce one live job", { timeout: 60_000 }, async () => {
    const ws = await Promise.all(Array.from({ length: 10 }, open));
    const doc = await addDoc();
    const ids = await Promise.all(ws.map((w) => enqueue(w, doc)));
    assert.ok(ids[0]);
    assert.deepEqual(new Set(ids), new Set([ids[0]]), "every caller got the same job");
    assert.equal(await jobCount(doc), 1);
    assert.equal(await enqueue(ws[0], doc, USER_B), null, "another account's enqueue is refused");
    assert.equal(await jobCount(doc), 1);
  });

  // 4 ---------------------------------------------------------------------------------------------------------------
  test("4. enqueue versus document deletion leaves no orphan job", { timeout: 60_000 }, async () => {
    const [h, e, x] = [await open(), await open(), await open()];

    // The delete holds the document; the enqueue waits for it, then finds nothing.
    const doc = await addDoc();
    const del = await beginService(h.c);
    await del.query("delete from public.documents where id = $1", [doc]);
    const enq = bg(enqueue(e, doc));
    await waitBlocked(e);
    await del.commit();
    assert.equal(await enq, null);
    assert.deepEqual([await docCount(doc), await jobCount(doc)], [0, 0]);

    // A third party holds the document; the enqueue and a delete both wait, and PostgreSQL wakes them in either order.
    for (let i = 0; i < 4; i++) {
      const d = await addDoc();
      const lock = await holdDoc(h, d);
      const enq2 = bg(enqueue(e, d));
      const del2 = bg(asService<{ id: string }>(x.c, "delete from public.documents where id = $1 returning id", [d]));
      await waitBlocked(e);
      await waitBlocked(x);
      await lock.rollback();
      const [job, deleted] = await Promise.all([enq2, del2]);
      assert.equal(deleted.rows.length, 1, "the delete always succeeds");
      assert.ok(job === null || typeof job === "string");
      assert.deepEqual([await docCount(d), await jobCount(d)], [0, 0], "no document, and no job left behind");
    }
  });

  // 5 ---------------------------------------------------------------------------------------------------------------
  test("5. complete versus document deletion never leaves partial invoice or document state", { timeout: 60_000 }, async () => {
    const [h, c] = [await open(), await open()];

    // The delete commits first: the complete waits for the document, finds it gone, saves nothing.
    {
      const { doc, job, version } = await claimed(h);
      const del = await beginService(h.c);
      await del.query("delete from public.documents where id = $1", [doc]);
      const done = bg(complete(c, { job: job.id, doc, version }));
      await waitBlocked(c);
      await del.commit();
      assert.equal((await done).outcome, "lease_lost");
      assert.deepEqual([await docCount(doc), await jobCount(doc), await invoices(doc), await lineItems(doc)], [0, 0, 0, 0]);
    }

    // The complete is in flight (uncommitted): a delete waits for it, nobody else sees a half-saved result, then the
    // delete removes the saved result completely, with its job, invoice and line items.
    {
      const { doc, job, version } = await claimed(h);
      const tx = await beginService(h.c);
      assert.equal((await completeIn(tx, { job: job.id, doc, version })).outcome, "saved");
      assert.deepEqual([(await docOf(doc)).status, await invoices(doc), (await jobOf(doc)).status], ["processing", 0, "running"], "uncommitted work is invisible");
      const del = bg(asService(c.c, "delete from public.documents where id = $1", [doc]));
      await waitBlocked(c);
      await tx.commit();
      await del;
      assert.deepEqual([await docCount(doc), await jobCount(doc), await invoices(doc), await lineItems(doc)], [0, 0, 0, 0]);
    }

    // The complete is in flight and then rolls back: the delete still removes everything, and nothing was ever saved.
    {
      const { doc, job, version } = await claimed(h);
      const tx = await beginService(h.c);
      assert.equal((await completeIn(tx, { job: job.id, doc, version })).outcome, "saved");
      const del = bg(asService(c.c, "delete from public.documents where id = $1", [doc]));
      await waitBlocked(c);
      await tx.rollback();
      await del;
      assert.deepEqual([await docCount(doc), await jobCount(doc), await invoices(doc), await lineItems(doc)], [0, 0, 0, 0]);
    }
  });

  // 6 ---------------------------------------------------------------------------------------------------------------
  test("6. complete versus fail: exactly one outcome wins, the other is fenced out", { timeout: 120_000 }, async () => {
    const [h, k, c1, c2] = [await open(), await open(), await open(), await open()];
    const seen = new Set<string>();
    for (let i = 0; i < 6; i++) {
      const { doc, job, version } = await claimed(k);
      const lock = await holdDoc(h, doc);
      const done = bg(complete(c1, { job: job.id, doc, version }));
      const failed = bg(fail(c2, job.id, "w1", 1));
      await waitBlocked(c1);
      await waitBlocked(c2);
      await lock.rollback();
      const [c, f] = [await done, await failed];

      if (c.outcome === "saved") {
        seen.add("complete");
        assert.equal(f, "lease_lost");
        assert.deepEqual([(await jobOf(doc)).status, (await docOf(doc)).status, await invoices(doc), await lineItems(doc)], ["succeeded", "needs_review", 1, 1]);
      } else {
        seen.add("fail");
        assert.equal(c.outcome, "lease_lost");
        assert.equal(f, "failed");
        assert.deepEqual([(await jobOf(doc)).status, (await docOf(doc)).status, await invoices(doc), await lineItems(doc)], ["failed", "failed", 0, 0]);
        assert.equal((await docOf(doc)).error, "Failed.");
      }
    }
    assert.ok(seen.size >= 1); // which side wins is PostgreSQL's choice; each run only ever has one winner
  });

  // 7 ---------------------------------------------------------------------------------------------------------------
  test("7. an expired worker can't overwrite, renew or fail a newer worker's job", { timeout: 60_000 }, async () => {
    const [h, w1, w2] = [await open(), await open(), await open()];
    const { doc, job } = await claimed(w1, "w1");
    await expire(job.id);
    const v0 = (await docOf(doc)).version;
    assert.equal((await complete(w1, { job: job.id, doc, version: v0 })).outcome, "lease_lost", "expired, not yet reclaimed");
    assert.equal(await renew(w1, job.id, "w1", 1), false);
    assert.equal(await invoices(doc), 0);

    const again = (await claim(w2, "w2"))!;
    assert.deepEqual([again.id, again.attempts], [job.id, 2], "reclaimed as attempt 2");
    const version = (await docOf(doc)).version; // the claim updated the document again

    // The stale worker's save, retry, failure and heartbeat are all refused while the new holder is untouched.
    assert.equal(await fail(w1, job.id, "w1", 1, true), "lease_lost");
    assert.equal(await renew(w1, job.id, "w1", 1), false);
    assert.deepEqual([(await jobOf(doc)).status, (await jobOf(doc)).locked_by, (await jobOf(doc)).attempts], ["running", "w2", 2]);

    // Both try to save at the same moment (the document is held so they truly overlap): only the current holder wins.
    const lock = await holdDoc(h, doc);
    const stale = bg(complete(w1, { job: job.id, doc, version, worker: "w1", attempt: 1, number: "INV-STALE" }));
    const fresh = bg(complete(w2, { job: job.id, doc, version, worker: "w2", attempt: 2, number: "INV-FRESH" }));
    await waitBlocked(w1);
    await waitBlocked(w2);
    await lock.rollback();
    assert.equal((await stale).outcome, "lease_lost");
    assert.equal((await fresh).outcome, "saved");
    assert.equal(await invoiceNumber(doc), "INV-FRESH");
    assert.equal((await jobOf(doc)).status, "succeeded");

    // And late, after everything finished, the stale worker still changes nothing.
    assert.equal((await complete(w1, { job: job.id, doc, version, attempt: 1, number: "INV-STALE" })).outcome, "lease_lost");
    assert.equal(await fail(w1, job.id, "w1", 1), "lease_lost");
    assert.equal(await invoiceNumber(doc), "INV-FRESH");
    assert.equal(await invoices(doc), 1);
  });

  // 8 ---------------------------------------------------------------------------------------------------------------
  test("8. a constraint failure during completion rolls back document, invoice, line items and job", { timeout: 60_000 }, async () => {
    const [w, obs] = [await open(), await open()];
    const { doc, job, version } = await claimed(w);
    // source_page 0 passes the JSON shape check but violates invoice_line_items.source_page > 0, after the document
    // update and the invoice insert have already happened inside the call.
    await assert.rejects(complete(w, { job: job.id, doc, version, edit: (r) => { r.lineItems[0].source_page = 0; } }), (e: { code?: string }) => e.code === "23514");

    // Seen from a different connection, as another client would: nothing of it survived.
    const seen = async <T>(sql: string) => (await obs.c.query(sql, [doc])).rows[0] as T;
    assert.deepEqual(await seen("select status, version::int as version, error from public.documents where id = $1"), { status: "processing", version, error: null });
    assert.deepEqual(await seen("select (select count(*)::int from public.invoices where document_id = $1) as invoices"), { invoices: 0 });
    assert.deepEqual(await seen("select status, attempts, locked_by, finished_at from public.extraction_jobs where document_id = $1"), { status: "running", attempts: 1, locked_by: "w1", finished_at: null });

    // The lease is intact: the same worker can still complete with a valid result.
    assert.equal((await complete(w, { job: job.id, doc, version })).outcome, "saved");
    assert.deepEqual([await invoices(doc), await lineItems(doc), (await jobOf(doc)).status], [1, 1, "succeeded"]);
  });

  // 9 ---------------------------------------------------------------------------------------------------------------
  test("9. privileges: browser roles can't use the queue; service_role can, with exactly its grants", { timeout: 60_000 }, async () => {
    const w = await open();
    const FUNCTIONS = [
      "public.enqueue_extraction_job(uuid, uuid)",
      "public.claim_extraction_job(text, text, int)",
      "public.renew_extraction_lease(uuid, text, int, int)",
      "public.fail_extraction_job(uuid, text, int, boolean, int, text, text)",
      "public.complete_extraction_job(uuid, text, int, uuid, uuid, bigint, text, text, text, jsonb, jsonb, jsonb, jsonb)",
      "public.save_document_state(uuid, uuid, bigint, text, text, text, jsonb, jsonb, jsonb, jsonb)",
    ];
    const has = async (sql: string, ...p: unknown[]) => (await one<{ ok: boolean }>(sql, p)).ok;
    for (const role of ["anon", "authenticated"])
      for (const f of FUNCTIONS) assert.equal(await has("select has_function_privilege($1, $2, 'execute') as ok", role, f), false, `${role} must not execute ${f}`);
    for (const f of FUNCTIONS) // PUBLIC (grantee 0) must not hold EXECUTE either, whatever anon/authenticated inherit
      assert.equal(await has("select not exists (select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where p.oid = $1::regprocedure and a.grantee = 0 and a.privilege_type = 'EXECUTE') as ok", f), true, `PUBLIC must not execute ${f}`);
    for (const f of FUNCTIONS) assert.equal(await has("select has_function_privilege('service_role', $1, 'execute') as ok", f), true, f);
    for (const role of ["anon", "authenticated"])
      for (const p of ["select", "insert", "update", "delete", "truncate", "references", "trigger"])
        assert.equal(await has("select has_table_privilege($1, 'public.extraction_jobs', $2) as ok", role, p), false, `${role} ${p}`);
    for (const [p, want] of [["select", true], ["insert", true], ["update", true], ["delete", false], ["truncate", false]] as const)
      assert.equal(await has("select has_table_privilege('service_role', 'public.extraction_jobs', $1) as ok", p), want, `service_role ${p}`);

    // And the same through real calls as each role: refused with 42501, nothing changes.
    const doc = await addDoc();
    const denied = (e: { code?: string }) => e.code === "42501";
    const calls: [string, unknown[]][] = [
      ["select * from public.extraction_jobs", []],
      ["insert into public.extraction_jobs (user_id, document_id, kind) values ($1, $2, 'invoice')", [USER_A, doc]],
      ["update public.extraction_jobs set status = 'failed'", []],
      ["delete from public.extraction_jobs", []],
      ["select public.enqueue_extraction_job($1, $2)", [USER_A, doc]],
      ["select * from public.claim_extraction_job('w', 'invoice', 150)", []],
      ["select public.renew_extraction_lease($1, 'w', 1, 150)", [doc]],
      ["select public.fail_extraction_job($1, 'w', 1, false, 0, 'x', 'Failed.')", [doc]],
    ];
    for (const user of [USER_A, null])
      for (const [sql, params] of calls) await assert.rejects(asUser(w.c, user, sql, params), denied, `${user ? "authenticated" : "anon"}: ${sql}`);
    assert.equal(await jobCount(doc), 0, "nothing was enqueued");

    const jobId = await enqueue(w, doc);
    assert.ok(jobId, "service_role may enqueue");
    assert.equal((await asService<{ n: number }>(w.c, "select count(*)::int as n from public.extraction_jobs")).rows[0].n, 1, "and read");
    await asService(w.c, "update public.extraction_jobs set last_error = 'x' where id = $1", [jobId]);
    await assert.rejects(asService(w.c, "delete from public.extraction_jobs where id = $1", [jobId]), denied, "service_role has no DELETE on jobs");
    await assert.rejects(asService(w.c, "select * from public.claim_extraction_job('w', 'invoice')"), (e: { code?: string }) => e.code === "42883", "the old two-argument claim is gone");
  });

  // 10 --------------------------------------------------------------------------------------------------------------
  test("10. global cap: never more than two live leases, even when claims overlap; expired leases free a slot", { timeout: 60_000 }, async () => {
    const [a, b, c] = [await open(), await open(), await open()];
    const active = async () => (await one<{ n: number }>("select count(*)::int as n from public.extraction_jobs where status = 'running' and locked_until > now()")).n;
    for (let i = 0; i < 4; i++) assert.ok(await enqueue(a, await addDoc()));

    const first = (await claim(a, "w1"))!;
    assert.ok(first);
    // A second claim is in flight (uncommitted) when a third starts: without the advisory lock the third would still
    // count one active job and take a job too. It must wait, then see two.
    const tx = await beginService(a.c);
    const second = (await tx.query<Job>("select * from public.claim_extraction_job('w2', 'invoice', 150)")).rows[0];
    assert.ok(second);
    const third = bg(claim(b, "w3"));
    await waitBlocked(b);
    await tx.commit();
    assert.equal(await third, null, "the third concurrent claim is refused");
    assert.equal(await active(), 2);
    assert.equal(await claim(c, "w4"), null, "and so is any later one while both leases are live");

    // An expired lease no longer counts: another job (here the expired one, crash recovery) can be claimed.
    await expire(first.id);
    const again = await claim(c, "w5");
    assert.ok(again);
    assert.equal(await active(), 2);
    assert.equal(await claim(c, "w6"), null, "back at the cap");

    // Finishing a job frees its slot as well.
    await asService(c.c, "select public.fail_extraction_job($1, 'w5', $2, false, 0, 'x', 'Failed.')", [again.id, again.attempts]);
    assert.ok(await claim(c, "w7"));
  });

  // 11 --------------------------------------------------------------------------------------------------------------
  test("11. fair scheduling: customer B gets a slot long before customer A's 20-job backlog is drained", { timeout: 60_000 }, async () => {
    const w = await open();
    await feed(w, USER_A, 20);
    await feed(w, USER_B, 2);
    const order: string[] = [];
    const take = async () => {
      const j = (await claim(w, `w${order.length}`))!;
      assert.ok(j);
      order.push(j.user_id);
      return j;
    };
    const a1 = await take(); // never-served tie: A's oldest job
    const b1 = await take(); // A holds a lease, B none
    assert.equal(await claim(w, "wx"), null, "both slots are taken");
    await finish(a1.id);
    await take(); // A 0 live, B 1 live
    await finish(b1.id);
    await take(); // B 0 live, A 1 live
    assert.deepEqual(order, [USER_A, USER_B, USER_A, USER_B]);
    const queued = (u: string) => one<{ n: number }>("select count(*)::int as n from public.extraction_jobs where user_id = $1 and status = 'queued'", [u]);
    assert.equal((await queued(USER_A)).n, 18, "A's backlog is still waiting");
    assert.equal((await queued(USER_B)).n, 0, "B has been served in full");
  });

  // 12 --------------------------------------------------------------------------------------------------------------
  test("12. a third customer arriving later gets the next free slot, then the rotation continues", { timeout: 60_000 }, async () => {
    const w = await open();
    await feed(w, USER_A, 10);
    await feed(w, USER_B, 10);
    const a = (await claim(w, "w1"))!;
    const b = (await claim(w, "w2"))!;
    assert.deepEqual([a.user_id, b.user_id], [USER_A, USER_B]);
    await feed(w, USER_C, 1); // arrives while both slots are busy, behind 18 queued jobs
    await finish(a.id);
    const c = (await claim(w, "w3"))!;
    assert.equal(c.user_id, USER_C, "the new customer is next, ahead of A's and B's backlogs");
    await finish(b.id);
    await finish(c.id);
    assert.equal((await claim(w, "w4"))!.user_id, USER_A, "then the least recently served: A");
  });

  // 13 --------------------------------------------------------------------------------------------------------------
  test("13. a customer never holds both slots while another customer has due work", { timeout: 60_000 }, async () => {
    const w = await open();
    await feed(w, USER_A, 5);
    await feed(w, USER_B, 2);
    const a1 = (await claim(w, "w1"))!;
    const b1 = (await claim(w, "w2"))!;
    assert.deepEqual([a1.user_id, b1.user_id], [USER_A, USER_B]);
    await finish(b1.id); // a slot frees up: A (already holding one) must not take it while B's second job is due
    assert.equal((await claim(w, "w3"))!.user_id, USER_B);
    const live = await rows<{ user_id: string; n: number }>("select user_id, count(*)::int as n from public.extraction_jobs where status = 'running' and locked_until > now() group by user_id order by user_id");
    assert.deepEqual(live, [{ user_id: USER_A, n: 1 }, { user_id: USER_B, n: 1 }]);
  });

  // 14 --------------------------------------------------------------------------------------------------------------
  test("14. a lone customer uses both slots (another customer's job that is not due yet doesn't count)", { timeout: 60_000 }, async () => {
    const w = await open();
    await feed(w, USER_A, 4);
    const [later] = (await feed(w, USER_B, 1)).jobs;
    await admin.c.query("update public.extraction_jobs set run_after = now() + interval '1 hour' where id = $1", [later]);
    assert.equal((await claim(w, "w1"))!.user_id, USER_A);
    assert.equal((await claim(w, "w2"))!.user_id, USER_A);
    assert.equal(await claim(w, "w3"), null, "the global cap of two still holds");
    assert.equal(await active(), 2);
  });

  // 15 --------------------------------------------------------------------------------------------------------------
  test("15. overlapping claims from eight connections keep the global cap and give each round to two different customers", { timeout: 120_000 }, async () => {
    const ws = await Promise.all(Array.from({ length: 8 }, open));
    for (const u of [USER_A, USER_B, USER_C]) await feed(ws[0], u, 4);
    for (let round = 0; round < 4; round++) {
      const got = (await Promise.all(ws.map((w, i) => claim(w, `r${round}w${i}`)))).filter((j): j is Job => j !== null);
      assert.equal(got.length, 2, `round ${round}: exactly the cap`);
      assert.equal(new Set(got.map((j) => j.id)).size, 2, "no job twice");
      assert.equal(new Set(got.map((j) => j.user_id)).size, 2, `round ${round}: two different customers, never one customer twice`);
      assert.equal(await active(), 2);
      for (const j of got) await finish(j.id);
    }
  });

  // 16 --------------------------------------------------------------------------------------------------------------
  test("16. a claim that waited for the advisory lock re-reads the state the earlier claim committed", { timeout: 60_000 }, async () => {
    const [a, b] = [await open(), await open()];
    await feed(a, USER_A, 3);
    await feed(a, USER_B, 1);
    const tx = await beginService(a.c);
    const first = (await tx.query<Job>("select * from public.claim_extraction_job('w1', 'invoice', 150)")).rows[0];
    assert.equal(first.user_id, USER_A);
    const second = bg(claim(b, "w2")); // waits for the advisory lock, then must see A's lease
    await waitBlocked(b);
    await tx.commit();
    assert.equal((await second)!.user_id, USER_B, "A already holds a lease, so B is next, not A's second job");
    assert.equal(await active(), 2);
  });

  // 17 --------------------------------------------------------------------------------------------------------------
  test("17. a retry's claim moves last_claimed_at; started_at keeps the first claim", { timeout: 60_000 }, async () => {
    const w = await open();
    const { job } = await claimed(w, "w1");
    const t1 = await stamps(job.id);
    assert.ok(t1.last);
    assert.equal(t1.last, t1.started, "first claim sets both");
    assert.equal(await fail(w, job.id, "w1", 1, true), "retrying");
    assert.equal((await stamps(job.id)).last, t1.last, "queueing a retry is not a claim");
    const again = (await claim(w, "w2"))!;
    assert.deepEqual([again.id, again.attempts], [job.id, 2]);
    const t2 = await stamps(job.id);
    assert.ok(t2.last! > t1.last!, "the retry's claim is later");
    assert.equal(t2.started, t1.started, "started_at stays the first claim");
  });

  // 18 --------------------------------------------------------------------------------------------------------------
  test("18. recovering an expired lease moves last_claimed_at; started_at keeps the first claim", { timeout: 60_000 }, async () => {
    const w = await open();
    const { job } = await claimed(w, "w1");
    const t1 = await stamps(job.id);
    await expire(job.id);
    const again = (await claim(w, "w2"))!;
    assert.deepEqual([again.id, again.attempts], [job.id, 2]);
    const t2 = await stamps(job.id);
    assert.ok(t2.last! > t1.last!);
    assert.equal(t2.started, t1.started);
  });

  // 19 --------------------------------------------------------------------------------------------------------------
  test("19. a locked candidate never blocks another customer; the slot is not handed to a customer already holding one", { timeout: 60_000 }, async () => {
    const [h, w] = [await open(), await open()];
    const a = await feed(h, USER_A, 2);
    const b = await feed(h, USER_B, 1);

    // A's oldest job is first in line but its document is locked: B is served, without waiting.
    let lock = await holdDoc(h, a.docs[0]);
    const got = (await claim(w, "w1"))!;
    assert.equal(got.id, b.jobs[0]);
    await lock.rollback();
    await finish(got.id);

    // Only A is due and its oldest job is locked: the claim moves on to A's next job instead of waiting.
    lock = await holdDoc(h, a.docs[0]);
    assert.equal((await claim(w, "w2"))!.id, a.jobs[1]);
    await lock.rollback();

    // A holds a lease and has due work; B's new job is due but its document is locked right now. A is not handed the
    // free slot (B has due work), so the claim returns nothing instead of waiting; once unlocked, B gets it.
    const b2 = await feed(h, USER_B, 1);
    lock = await holdDoc(h, b2.docs[0]);
    assert.equal(await claim(w, "w3"), null);
    await lock.rollback();
    assert.equal((await claim(w, "w4"))!.id, b2.jobs[0]);
    assert.equal((await jobOf(a.docs[0])).status, "queued", "A's first job was never taken");
  });

  // 20 --------------------------------------------------------------------------------------------------------------
  test("20. browser roles can't reach queue or fairness metadata; service_role can; claim is SECURITY INVOKER", { timeout: 60_000 }, async () => {
    const w = await open();
    const has = async (sql: string, ...p: unknown[]) => (await one<{ ok: boolean }>(sql, p)).ok;
    for (const role of ["anon", "authenticated"])
      for (const p of ["select", "insert", "update", "references"])
        assert.equal(await has("select has_column_privilege($1, 'public.extraction_jobs', 'last_claimed_at', $2) as ok", role, p), false, `${role} ${p} last_claimed_at`);
    for (const p of ["select", "insert", "update"])
      assert.equal(await has("select has_column_privilege('service_role', 'public.extraction_jobs', 'last_claimed_at', $1) as ok", p), true, `service_role ${p} last_claimed_at`);
    const denied = (e: { code?: string }) => e.code === "42501";
    for (const user of [USER_A, null]) {
      await assert.rejects(asUser(w.c, user, "select last_claimed_at, started_at from public.extraction_jobs"), denied);
      await assert.rejects(asUser(w.c, user, "update public.extraction_jobs set last_claimed_at = now()"), denied);
    }
    assert.equal((await one<{ n: number }>("select count(*)::int as n from pg_policies where schemaname = 'public' and tablename = 'extraction_jobs'")).n, 0, "no RLS policy lets a browser role in");
    const fn = await one<{ definer: boolean; cfg: string[] | null }>("select prosecdef as definer, proconfig as cfg from pg_proc where oid = 'public.claim_extraction_job(text, text, int)'::regprocedure");
    assert.equal(fn.definer, false);
    assert.ok(fn.cfg?.some((c) => c.startsWith("search_path=")), "search_path is pinned");
    const idx = (await rows<{ indexname: string }>("select indexname from pg_indexes where tablename = 'extraction_jobs'")).map((r) => r.indexname);
    for (const name of ["extraction_jobs_user_due_idx", "extraction_jobs_user_claimed_idx", "extraction_jobs_lease_idx"]) assert.ok(idx.includes(name), name);
    for (const name of ["extraction_jobs_queued_idx", "extraction_jobs_user_started_idx"]) assert.ok(!idx.includes(name), `${name} is gone`);
  });
});

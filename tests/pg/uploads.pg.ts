// Phase 0 direct uploads on a REAL PostgreSQL (local throwaway server only, see tests/pg/target.ts): the functions of
// 20261201000000_direct_uploads.sql called from several independent connections at once, so the per-customer advisory
// lock and the intent row lock really contend (PGlite has one connection and cannot show that). Skipped unless
// PHASEB_PG_URL is set. Run: npm run test:pg
import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import type { Client } from "pg";
import { USER_A, USER_B } from "../supabase-server-stub.mjs";
import { asService, closeAll, connect, enabled, migrate, reset } from "./pgreal.ts";

let admin: Client;
let mine: Client[] = [];
const open = async (n: number) => {
  const cs = await Promise.all(Array.from({ length: n }, connect));
  for (const c of cs) await c.query("set lock_timeout = '20s'");
  mine.push(...cs);
  return cs;
};
const count = async (sql: string, ...p: unknown[]) => Number((await admin.query(`select count(*) as n from ${sql}`, p)).rows[0].n);
const outcomes = <T>(rs: PromiseSettledResult<T>[]) => rs.map((r) => (r.status === "fulfilled" ? "ok" : (r.reason as { code?: string }).code ?? "error")).sort();

const createIntent = (c: Client, user: string, name: string, maxPending: number | null, maxPages: number | null, sha256 = "a".repeat(64)) =>
  asService<{ r: { id: string; reused: boolean } }>(c, "select public.create_upload_intent($1, $2, 1000, $5, 1800, $3, $4) as r", [user, name, maxPending, maxPages, sha256]).then((x) => x.rows[0].r);
const fin = (c: Client, user: string, id: string) =>
  asService<{ r: { outcome: string; document_id?: string } }>(c, "select public.finalize_upload_intent($1, $2, 1000, 1, 'queued', null) as r", [user, id]).then((x) => x.rows[0].r);

describe("Phase 0 direct uploads on real PostgreSQL (127.0.0.1:54329/phaseb_test)", { skip: !enabled, timeout: 300_000 }, () => {
  before(async () => {
    try {
      admin = await connect();
      await reset(admin);
      await migrate(admin);
      await admin.query("insert into auth.users (id) values ($1), ($2)", [USER_A, USER_B]);
    } catch (e) {
      await closeAll();
      throw e;
    }
  });
  beforeEach(() => admin.query("delete from public.upload_intents; delete from public.documents; delete from public.usage_records"));
  afterEach(async () => {
    await admin.query("select pg_terminate_backend(pid) from pg_stat_activity where application_name = 'phaseb-test' and datname = 'phaseb_test' and pid <> pg_backend_pid()");
    mine = [];
  });
  after(closeAll);

  test("pending-upload limit: eight simultaneous intents with room for three create exactly three", async () => {
    const cs = await open(8);
    const rs = await Promise.allSettled(cs.map((c, i) => createIntent(c, USER_A, `f${i}.pdf`, 3, null)));
    assert.deepEqual(outcomes(rs), ["QU001", "QU001", "QU001", "QU001", "QU001", "ok", "ok", "ok"]);
    assert.equal(await count("public.upload_intents where state = 'pending'"), 3);
  });

  test("monthly quota: simultaneous intents never pass the page limit together", async () => {
    await admin.query("insert into public.usage_records (user_id, kind, pages, period_start) values ($1, 'invoice', 3, (date_trunc('month', now() at time zone 'utc'))::date)", [USER_A]);
    const cs = await open(8);
    const rs = await Promise.allSettled(cs.map((c, i) => createIntent(c, USER_A, `f${i}.pdf`, null, 5)));
    assert.deepEqual(outcomes(rs), ["QP001", "QP001", "QP001", "QP001", "QP001", "QP001", "ok", "ok"], "5 - 3 used = two pending uploads");
    assert.equal(await count("public.upload_intents where state = 'pending'"), 2);
  });

  test("one customer's lock doesn't limit another customer", async () => {
    const cs = await open(4);
    const rs = await Promise.allSettled(cs.map((c, i) => createIntent(c, i % 2 ? USER_B : USER_A, `f${i}.pdf`, 2, null)));
    assert.deepEqual(outcomes(rs), ["ok", "ok", "ok", "ok"]);
  });

  test("the same file requested at the same time gives one intent", async () => {
    const cs = await open(6);
    const rs = await Promise.all(cs.map((c) => createIntent(c, USER_A, "same.pdf", 10, null)));
    assert.equal(new Set(rs.map((r) => r.id)).size, 1);
    assert.equal(rs.filter((r) => !r.reused).length, 1);
    assert.equal(await count("public.upload_intents"), 1);
  });

  test("same name and size but different contents, requested at the same time, get separate intents", async () => {
    const cs = await open(6);
    const rs = await Promise.all(cs.map((c, i) => createIntent(c, USER_A, "same.pdf", 10, null, String(i % 2).repeat(64))));
    assert.equal(new Set(rs.map((r) => r.id)).size, 2, "one per distinct content");
    assert.equal(await count("public.upload_intents"), 2);
  });

  test("finalize claim: of eight simultaneous claims exactly one wins; an expired lease can be taken over", async () => {
    const [first] = await open(1);
    const { id } = await createIntent(first, USER_A, "a.pdf", null, null);
    const cs = await open(8);
    const claim = (c: Client) => asService<{ r: { outcome: string } }>(c, "select public.claim_upload_finalize($1, $2) as r", [USER_A, id]).then((x) => x.rows[0].r.outcome);
    const got = (await Promise.all(cs.map(claim))).sort();
    assert.deepEqual(got, ["busy", "busy", "busy", "busy", "busy", "busy", "busy", "claimed"]);
    await admin.query("update public.upload_intents set finalize_claimed_until = now() - interval '1 second' where id = $1", [id]);
    assert.deepEqual((await Promise.all(cs.map(claim))).sort(), ["busy", "busy", "busy", "busy", "busy", "busy", "busy", "claimed"], "one new holder after expiry");
  });

  test("finalize: simultaneous finalizations create one document; the rest see already_finalized", async () => {
    const [first] = await open(1);
    const { id } = await createIntent(first, USER_A, "a.pdf", null, null);
    const cs = await open(8);
    const rs = await Promise.all(cs.map((c) => fin(c, USER_A, id)));
    assert.deepEqual(rs.map((r) => r.outcome).sort(), ["already_finalized", "already_finalized", "already_finalized", "already_finalized", "already_finalized", "already_finalized", "already_finalized", "created"]);
    assert.equal(new Set(rs.map((r) => r.document_id)).size, 1);
    assert.equal(await count("public.documents"), 1);
    assert.equal(await count("public.upload_intents where state = 'finalized'"), 1);
  });

  test("finalize then enqueue, repeated and concurrent: one document, one job", async () => {
    const [first] = await open(1);
    const { id } = await createIntent(first, USER_A, "a.pdf", null, null);
    const cs = await open(8);
    const rs = await Promise.all(cs.map((c) => fin(c, USER_A, id)));
    const doc = rs[0].document_id!;
    const jobs = await Promise.all(cs.map((c) => asService<{ r: string | null }>(c, "select public.enqueue_extraction_job($1, $2, 10, 100) as r", [USER_A, doc]).then((x) => x.rows[0].r)));
    assert.equal(new Set(jobs).size, 1);
    assert.ok(jobs[0]);
    assert.equal(await count("public.extraction_jobs where document_id = $1", doc), 1);
    assert.equal(await count("public.documents"), 1);
  });

  test("cleanup claims never overlap across connections and never touch a finalized intent", async () => {
    const [first] = await open(1);
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) ids.push((await createIntent(first, USER_A, `f${i}.pdf`, null, null)).id);
    const done = await fin(first, USER_A, ids[0]);
    assert.equal(done.outcome, "created");
    await admin.query("update public.upload_intents set expires_at = now() - interval '3 hours', url_expires_at = now() - interval '3 hours'");
    const cs = await open(4);
    const rs = await Promise.all(cs.map((c) => asService<{ r: { id: string }[] }>(c, "select public.claim_upload_cleanup(10, 900) as r, pg_sleep(0.5)").then((x) => x.rows[0].r)));
    const claimed = rs.flat().map((r) => r.id);
    assert.equal(new Set(claimed).size, claimed.length, "no intent handed to two cleanups");
    assert.ok(!claimed.includes(ids[0]), "the finalized intent is never claimed");
    assert.equal(claimed.length, 5);
  });
});

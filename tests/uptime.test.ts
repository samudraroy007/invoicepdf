// Uptime monitor SQL (supabase/migrations/20270102000000_uptime_monitor.sql) on PGlite: when it alerts, what it stores, who can read it.
// pg_net is a stand-in (tests/pglite.ts) that records requests; answers are written by hand.
import assert from "node:assert/strict";
import { before, beforeEach, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { asService, asUser, migrate } from "./pglite.ts";

const SITE = "https://site.example/internal/health", HOOK = "https://discord.example/hook";
const db = new PGlite();
before(() => migrate(db));
beforeEach(async () => {
  await db.exec("truncate net.sent, net._http_response, public.uptime_outages; delete from public.uptime_monitor; insert into public.uptime_monitor default values");
  await db.query("update public.uptime_monitor set url = $1, webhook_url = $2", [SITE, HOOK]);
});

/** One minute passes: the site gives `status` (null = no answer) to a waiting check, Discord gives `discord`, then the job runs. */
async function minute(status: number | null, discord = 204) {
  await db.exec("update public.uptime_monitor set checked_at = checked_at - interval '1 minute', failing_since = failing_since - interval '1 minute'");
  await db.query("insert into net._http_response select request_id, $1::int, $1::int is null, null from public.uptime_monitor where request_id is not null", [status]);
  await db.query("insert into net._http_response select message_id, $1::int, false, null from public.uptime_monitor where message_id is not null", [discord]);
  await db.exec("select public.uptime_tick()");
}
const posts = async () => (await db.query<{ t: string }>("select body ->> 'content' t from net.sent where url = $1 order by id", [HOOK])).rows.map((r) => r.t);
const checks = async () => (await db.query("select 1 from net.sent where url = $1", [SITE])).rows.length;

test("up: says so once, then checks every 5 minutes without more messages", async () => {
  for (let i = 0; i < 21; i++) await minute(200);
  assert.equal(await checks(), 5);
  assert.deepEqual(await posts(), ["🟢 InvoicePulls uptime monitor is on. The site is up."]);
});

test("one failed check is a blip; two in a row alert once, and recovery is announced and recorded", async () => {
  await minute(200); await minute(200);
  const fail = async (status: number | null) => { // until the next failed answer is read
    const before = (await db.query<{ n: string | null }>("select failing_since n from public.uptime_monitor")).rows[0].n;
    while (!before && !(await db.query<{ n: string | null }>("select failing_since n from public.uptime_monitor")).rows[0].n) await minute(status);
  };
  await fail(503); await minute(200);
  assert.equal((await posts()).length, 1, "a blip sends nothing");
  await fail(503);
  for (let i = 0; i < 4; i++) await minute(503);
  assert.deepEqual((await posts()).slice(1), [`🔴 InvoicePulls is DOWN (HTTP 503): ${SITE}`]);
  await minute(200);
  assert.match((await posts())[2], /back up after 5 minutes/);
  const { rows } = await asService<{ reason: string; ended_at: unknown }>(db, "select reason, ended_at from public.uptime_outages");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].reason, "HTTP 503");
  assert.ok(rows[0].ended_at);
});

test("no answer counts as down, and a message Discord refused is sent again", async () => {
  await minute(null); await minute(null); await minute(null);
  assert.deepEqual(await posts(), [`🔴 InvoicePulls is DOWN (no answer in 20 seconds): ${SITE}`]);
  await minute(null, 500);
  assert.equal((await posts()).length, 2);
  await minute(null); await minute(null);
  assert.equal((await posts()).length, 2);
});

test("off without an address; only the hub's role can read it, and never the webhook address", async () => {
  await db.exec("update public.uptime_monitor set url = null");
  await minute(200);
  assert.equal(await checks(), 0);
  // The same columns as admin-hub/src/app/admin/uptime/page.tsx.
  const { rows } = await asService<{ alerts_on: boolean }>(db, "select url, alerts_on, up, failing_since, checked_at, message from public.uptime_monitor");
  assert.equal(rows[0].alerts_on, true);
  await assert.rejects(asService(db, "select webhook_url from public.uptime_monitor"), /permission denied/);
  for (const sql of ["select id from public.uptime_monitor", "select id from public.uptime_outages", "select public.uptime_tick()"])
    for (const user of [null, "00000000-0000-4000-8000-00000000000a"]) await assert.rejects(asUser(db, user, sql), /permission denied/);
});

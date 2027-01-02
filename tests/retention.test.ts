// Document retention: expiry on insert, the Extend route, the sweep, and the database triggers (PGlite, real migrations).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { before, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import * as extend from "../app/api/documents/extend/route.ts";
import { pdfPath, savePdf } from "../lib/db.ts";
import { workspaceDb } from "../lib/owner.ts";
import { PERKS } from "../lib/pricing.ts";
import { repo } from "../lib/repo/index.ts";
import { createSupabaseRepo } from "../lib/repo/supabase.ts";
import { expiresSoon, expiryFrom, keptUntil, RETENTION_DAYS, timeLeft } from "../lib/retention.ts";
import type { Doc } from "../lib/schema.ts";
import { sweepDeps, sweepExpired } from "../lib/sweep.ts";
import fs from "node:fs";
import { pgrest } from "./postgrest.ts";
import { migrate } from "./pglite.ts";
import { readStore, mutateStore } from "./store.ts";
import { signInAs, USER_A, USER_B } from "./supabase-server-stub.mjs";

const DAY = 86_400_000;
const doc = (userId: string, o: Partial<Doc> = {}): Doc => {
  const at = new Date().toISOString();
  return { id: randomUUID(), userId, fileName: "a.pdf", size: 1, pages: 1, status: "needs_review", extractor: null, error: null, invoice: null, issues: [], createdAt: at, updatedAt: at, ...o };
};
const stored = (id: string) => readStore().documents.find((d) => d.id === id);
const post = (ids: unknown) => extend.POST(new Request("http://test.local", { method: "POST", body: JSON.stringify({ ids }), headers: { "content-type": "application/json" } }));

test("time left reads in the largest whole unit, and the last day is flagged", () => {
  const now = Date.parse("2026-12-05T00:00:00Z");
  assert.equal(timeLeft(expiryFrom(now), now), `${RETENTION_DAYS} days`);
  assert.equal(timeLeft(new Date(now + 30 * 3_600_000).toISOString(), now), "30 hours");
  assert.equal(timeLeft(new Date(now + 60_000).toISOString(), now), "1 minute");
  assert.equal(timeLeft(new Date(now - 1).toISOString(), now), "now");
  assert.equal(expiresSoon(new Date(now + DAY - 1).toISOString(), now), true);
  assert.equal(expiresSoon(expiryFrom(now), now), false);
});

test("a new document expires one retention period after upload", async () => {
  const d = doc(USER_A);
  await repo.insertDocument(d);
  const left = Date.parse(stored(d.id)!.expiresAt!) - Date.now();
  assert.ok(Math.abs(left - RETENTION_DAYS * DAY) < 60_000);
});

test("Extend: own documents get a full period from now; another user's ids are ignored; signed out is refused", async (t) => {
  const mine = doc(USER_A, { expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
  const theirs = doc(USER_B, { expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
  mutateStore((db) => void db.documents.push(mine, theirs));
  signInAs(USER_A);
  assert.equal((await post([mine.id])).status, 403, "free files can't be extended");
  assert.equal(stored(mine.id)!.expiresAt, mine.expiresAt);
  // A paid plan, looked up on the Supabase store only.
  const real = workspaceDb.client, sub = { plan: "pro", status: "pending", provider_plan_id: "p", current_period_end: null };
  const query: object = new Proxy({}, { get: (_, k) => (k === "then" ? (ok: (v: unknown) => void) => ok({ data: [sub], error: null }) : () => query) });
  workspaceDb.client = (() => ({ from: () => query })) as never;
  const store = process.env.DATA_STORE;
  process.env.DATA_STORE = "supabase";
  t.after(() => { workspaceDb.client = real; process.env.DATA_STORE = store; if (store === undefined) delete process.env.DATA_STORE; });
  const res = await post([mine.id, theirs.id, "not-an-id"]);
  assert.equal((await res.json()).extended, 1);
  assert.ok(Date.parse(stored(mine.id)!.expiresAt!) - Date.now() > (PERKS.pro.retentionDays - 0.01) * DAY);
  assert.equal(stored(theirs.id)!.expiresAt, theirs.expiresAt);
  signInAs(null);
  assert.equal((await post([mine.id])).status, 401);
  signInAs(USER_A);
});

test("sweep: deletes only expired documents and their PDFs, for every owner; a later extension wins", async () => {
  const past = new Date(Date.now() - 1000).toISOString();
  const a = doc(USER_A, { expiresAt: past }), b = doc(USER_B, { expiresAt: past }), live = doc(USER_A, { expiresAt: expiryFrom() });
  const legacy = doc(USER_A); // stored before retention existed: no expiry yet
  mutateStore((db) => void db.documents.push(a, b, live, legacy));
  for (const d of [a, b, live]) savePdf(d.id, Buffer.from("%PDF-1.4"));
  // extended between being listed and being deleted: the delete re-checks the expiry
  const raced = doc(USER_A, { expiresAt: past });
  mutateStore((db) => void db.documents.push(raced));
  const realList = repo.listExpired;
  repo.listExpired = async (...args) => {
    const found = await realList.apply(repo, args);
    await repo.extendDocuments(USER_A, [raced.id], expiryFrom());
    return found;
  };
  try {
    assert.equal(await sweepExpired(), 2);
  } finally {
    repo.listExpired = realList;
  }
  assert.equal(stored(a.id), undefined);
  assert.equal(stored(b.id), undefined);
  assert.ok(stored(live.id) && stored(raced.id));
  assert.ok(stored(legacy.id)!.expiresAt! > new Date().toISOString(), "legacy documents get a full period, not deletion");
  assert.equal(fs.existsSync(pdfPath(a.id)), false);
  assert.equal(fs.existsSync(pdfPath(live.id)), true);
});

test("sweep: a document uploaded before an upgrade is kept for the plan's period, and nothing is deleted when the plan can't be read", async () => {
  const at = (days: number) => new Date(Date.now() - days * DAY).toISOString();
  const young = doc(USER_A, { createdAt: at(4), expiresAt: at(1) }), old = doc(USER_A, { createdAt: at(400), expiresAt: at(1) });
  const free = doc(USER_B, { createdAt: at(4), expiresAt: at(1) });
  mutateStore((db) => void db.documents.push(young, old, free));
  const real = sweepDeps.days;
  try {
    sweepDeps.days = async () => { throw new Error("database down"); };
    assert.equal(await sweepExpired(), 0);
    assert.ok(stored(young.id) && stored(old.id) && stored(free.id));
    sweepDeps.days = async (owner) => (owner === USER_A ? 365 : RETENTION_DAYS);
    assert.equal(await sweepExpired(), 2);
  } finally {
    sweepDeps.days = real;
  }
  assert.equal(stored(old.id), undefined);
  assert.equal(stored(free.id), undefined);
  assert.equal(stored(young.id)?.expiresAt, expiryFrom(Date.parse(young.createdAt), 365));
  assert.equal(keptUntil(young, 365), expiryFrom(Date.parse(young.createdAt), 365), "the page shows the same date");
  assert.equal(keptUntil({ createdAt: at(4), expiresAt: at(-500) }, 365), keptUntil({ createdAt: at(4), expiresAt: at(-500) }, 3), "never shortened");
});

// ---------- Supabase: the real migration's default and triggers ----------

const db = new PGlite();
const sb = createSupabaseRepo(() => pgrest(db));
const U = "00000000-0000-4000-8000-00000000000a";
before(async () => {
  await migrate(db);
  await db.query("insert into auth.users (id, email) values ($1, 'a@example.com')", [U]);
});
const row = async (id: string) => (await db.query<{ version: number; updated_at: string; expires_at: string }>(
  "select version, updated_at::text, expires_at::text from public.documents where id = $1", [id])).rows[0];

test("Supabase: inserts get the 7-day default; extending changes neither version nor updated_at; an edit still bumps both", async () => {
  const d = doc(U);
  await sb.insertDocument(d);
  const first = await row(d.id);
  const days = (Date.parse(first.expires_at) - Date.now()) / DAY;
  assert.ok(Math.abs(days - RETENTION_DAYS) < 0.01, "matches RETENTION_DAYS");
  assert.equal((await sb.getDocument(U, d.id))!.expiresAt, new Date(first.expires_at).toISOString());

  const until = new Date(Date.now() + 2 * DAY).toISOString();
  assert.deepEqual(await sb.extendDocuments(U, [d.id, randomUUID()], until), [d.id]);
  const extended = await row(d.id);
  assert.equal(new Date(extended.expires_at).toISOString(), until);
  assert.equal(extended.version, first.version);
  assert.equal(extended.updated_at, first.updated_at);

  await db.query("update public.documents set error = 'x' where id = $1", [d.id]);
  assert.equal((await row(d.id)).version, first.version + 1);
});

test("Supabase: listExpired spans owners; delete with a cutoff keeps documents extended past it", async () => {
  const d = doc(U), kept = doc(U);
  await sb.insertDocument(d);
  await sb.insertDocument(kept);
  await db.query("update public.documents set expires_at = now() - interval '1 minute' where id = any($1)", [[d.id, kept.id]]);
  const now = new Date().toISOString();
  assert.deepEqual((await sb.listExpired(now, 10)).map((x) => x.id).sort(), [d.id, kept.id].sort());
  await sb.extendDocuments(U, [kept.id], expiryFrom());
  assert.deepEqual(await sb.deleteDocuments(U, [d.id, kept.id], now), [d.id]);
  assert.ok(await sb.getDocument(U, kept.id));
});

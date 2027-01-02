// Razorpay billing: webhook signature, dedupe, ordering and tagging; the subscribe route; page limits. Real migrations
// on PGlite through the PostgREST stand-in; Razorpay's API is a fake fetch. Never the network or a real account.
import assert from "node:assert/strict";
import type { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, randomUUID } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import * as cancel from "../app/api/billing/cancel/route.ts";
import * as change from "../app/api/billing/change/route.ts";
import * as subscribe from "../app/api/billing/subscribe/route.ts";
import * as topup from "../app/api/billing/topup/route.ts";
import * as webhook from "../app/api/webhooks/razorpay/route.ts";
import { cancelSubscription, handleWebhook, pageAllowance, planPageLimit, verifySignature, type SubscriptionRow } from "../lib/billing.ts";
import { createJobQueue } from "../lib/queue.ts";
import { FREE_MONTHLY_PAGES, PLANS, regionalPricing } from "../lib/pricing.ts";
import { resolveDisplayPricing } from "../lib/region.ts";
import { deleteAccount } from "../lib/account.ts";
import { billingDb, shownSubscription } from "../lib/razorpay.ts";
import plans from "../lib/razorpay-plans.json" with { type: "json" };
import { migrate } from "./pglite.ts";
import { pgrest } from "./postgrest.ts";
import { mockStorage } from "./storage-mock.ts";
import { signInAs, USER_A, USER_B } from "./supabase-server-stub.mjs";

const SECRET = "whsec_test";
const db = new PGlite();
const client = () => pgrest(db);
billingDb.client = client;
const realFetch = globalThis.fetch;
// Test plan ids for the keys used here (the real ones come from scripts/razorpay-plans.mjs).
const testPlans = plans.test as Record<string, string>;
Object.assign(testPlans, { "pro-in-inr-month": "plan_PROININR0001", "pro-t1-usd-month": "plan_PROT1USD0001", "starter-in-inr-year": "plan_STARTINYEAR1" });

before(async () => {
  await migrate(db);
  await db.query("insert into auth.users (id) values ($1), ($2)", [USER_A, USER_B]);
  Object.assign(process.env, { RAZORPAY_KEY_ID: "rzp_test_abc", RAZORPAY_KEY_SECRET: "sk_test", RAZORPAY_WEBHOOK_SECRET: SECRET });
});
after(() => {
  for (const k of ["pro-in-inr-month", "pro-t1-usd-month", "starter-in-inr-year"]) delete testPlans[k];
});
beforeEach(async () => {
  await db.exec("delete from public.billing_events; delete from public.subscriptions; delete from public.audit_logs; delete from public.documents; delete from public.usage_records; delete from public.page_topups;");
  globalThis.fetch = realFetch;
  signInAs(USER_A);
});

const sign = (raw: string, secret = SECRET) => createHmac("sha256", secret).update(raw).digest("hex");
const T0 = 1_800_000_000; // seconds
function delivery(event: string, o: { id?: string; status?: string; at?: number; app?: string; start?: number; end?: number; planId?: string; eventId?: string } = {}) {
  const raw = JSON.stringify({
    entity: "event", event, created_at: o.at ?? T0,
    payload: { subscription: { entity: { id: o.id ?? "sub_A", status: o.status ?? "active", plan_id: o.planId ?? "plan_PROININR0001", customer_id: "cust_1", current_start: o.start ?? T0, current_end: o.end ?? T0 + 30 * 86400, notes: { app: o.app ?? "invoicepdf", user_id: USER_A } } } },
  });
  return { raw, headers: new Headers({ "x-razorpay-signature": sign(raw), "x-razorpay-event-id": o.eventId ?? randomUUID() }) };
}
const undone: string[] = []; // Razorpay calls the webhook made
const send = (d: { raw: string; headers: Headers }) => handleWebhook(client, d.raw, d.headers, SECRET, async (path) => void undone.push(path));
const row = async (id = "sub_A") => (await db.query<{ status: string; current_period_end: Date; plan: string; monthly_page_limit: number; last_event_at: Date }>("select * from public.subscriptions where provider_subscription_id = $1", [id])).rows[0];
const created = (user = USER_A, id = "sub_A", planId = "plan_PROININR0001") =>
  db.query("insert into public.subscriptions (user_id, plan, status, provider_subscription_id, provider_plan_id, monthly_page_limit) values ($1, 'pro', 'created', $2, $3, $4)", [user, id, planId, PLANS.pro.monthlyPages]);

test("signature: good passes; a bad signature or a tampered body fails", () => {
  const raw = '{"event":"subscription.activated"}';
  assert.equal(verifySignature(raw, sign(raw), SECRET), true);
  assert.equal(verifySignature(raw, sign(raw, "other"), SECRET), false);
  assert.equal(verifySignature(raw.replace("activated", "charged"), sign(raw), SECRET), false);
  assert.equal(verifySignature(raw, null, SECRET), false);
  assert.equal(verifySignature(raw, sign(raw), undefined), false, "no secret configured = nothing verifies");
  assert.equal(verifySignature(raw, "abc", SECRET), false, "wrong length");
});

test("webhook route: bad signature is 400 and changes nothing; a good one activates the plan with an audit row", async () => {
  await created();
  const d = delivery("subscription.activated");
  const bad = await webhook.POST(new Request("http://t/api/webhooks/razorpay", { method: "POST", body: d.raw.replace("active", "halted"), headers: d.headers }));
  assert.equal(bad.status, 400);
  assert.equal((await row()).status, "created");
  const ok = await webhook.POST(new Request("http://t/api/webhooks/razorpay", { method: "POST", body: d.raw, headers: d.headers }));
  assert.equal(ok.status, 200);
  const r = await row();
  assert.equal(r.status, "active");
  assert.equal(r.current_period_end.getTime(), (T0 + 30 * 86400) * 1000);
  const audit = (await db.query<{ action: string; metadata: object }>("select action, metadata from public.audit_logs")).rows;
  assert.deepEqual(audit, [{ action: "subscription.activated", metadata: { provider_subscription_id: "sub_A", status: "active" } }]);
});

test("webhook: the same event id twice is applied once", async () => {
  await created();
  const d = delivery("subscription.activated", { eventId: "evt_1" });
  assert.equal((await send(d)).result, "applied");
  await db.query("update public.subscriptions set status = 'pending'"); // would be undone by a second apply
  assert.equal((await send(d)).result, "duplicate");
  assert.equal((await row()).status, "pending");
  assert.equal((await db.query("select 1 from public.billing_events")).rows.length, 1);
});

test("webhook: an older event arriving late never overwrites a newer one", async () => {
  await created();
  assert.equal((await send(delivery("subscription.halted", { status: "halted", at: T0 + 100 }))).result, "applied");
  assert.equal((await send(delivery("subscription.activated", { status: "active", at: T0 }))).result, "stale");
  assert.equal((await row()).status, "halted");
});

test("webhook: events of the other project on the shared account are ignored and not stored", async () => {
  await created();
  for (const app of ["lilcosmo", ""]) assert.deepEqual(await send(delivery("subscription.activated", { app })), { status: 200, result: "ignored" });
  assert.equal((await row()).status, "created");
  assert.equal((await db.query("select 1 from public.billing_events")).rows.length, 0);
});

test("webhook: charged moves the period on; authenticated never moves a live plan back; halted revokes access", async () => {
  await created();
  await send(delivery("subscription.activated", { at: T0 }));
  await send(delivery("subscription.authenticated", { status: "authenticated", at: T0 }));
  assert.equal((await row()).status, "active");
  const next = T0 + 60 * 86400;
  await send(delivery("subscription.charged", { at: T0 + 30 * 86400, start: T0 + 30 * 86400, end: next }));
  assert.equal((await row()).current_period_end.getTime(), next * 1000);
  // Period far in the future so it counts now.
  await send(delivery("subscription.charged", { at: T0 + 40 * 86400, end: Math.floor(Date.now() / 1000) + 86400 }));
  assert.equal(await planPageLimit(client, USER_A), PLANS.pro.monthlyPages);
  await send(delivery("subscription.pending", { status: "pending", at: T0 + 41 * 86400 }));
  assert.equal(await planPageLimit(client, USER_A), PLANS.pro.monthlyPages, "pending keeps access while Razorpay retries");
  await send(delivery("subscription.halted", { status: "halted", at: T0 + 50 * 86400 }));
  assert.equal(await planPageLimit(client, USER_A), FREE_MONTHLY_PAGES);
});

test("webhook: a plan change from Razorpay updates plan and page limit", async () => {
  await created();
  await send(delivery("subscription.updated", { planId: "plan_STARTINYEAR1" }));
  const r = await row();
  assert.deepEqual([r.plan, r.monthly_page_limit], ["starter", PLANS.starter.monthlyPages]);
});

/** Fake Razorpay: records each call's body and answers like POST /v1/subscriptions. */
function fakeRazorpay() {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init.body)) });
    return Response.json({ id: `sub_${calls.length}`, status: "created" });
  }) as typeof fetch;
  return calls;
}
/** Runs fn inside a Netlify request whose platform geo says `country` (what getContext() reads). */
const onNetlify = <T>(country: string | undefined, fn: () => T): T =>
  (globalThis as Record<symbol, AsyncLocalStorage<unknown>>)[Symbol.for("@netlify/functions/request-context-store")]
    .run({ context: { geo: country ? { country: { code: country } } : {} } }, fn);
const sub = (body: unknown, country: string | undefined = "IN", headers: Record<string, string> = {}) =>
  onNetlify(country, () => subscribe.POST(new Request("http://t/api/billing/subscribe", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", ...headers } })));

test("subscribe: a spoofed edge header or browser language can't lower the price; checkout matches the shown price", async () => {
  const env = process.env as Record<string, string | undefined>;
  const was = env.NODE_ENV;
  env.NODE_ENV = "production";
  try {
    const calls = fakeRazorpay();
    const res = await sub({ plan: "starter", interval: "month" }, "", { "x-vercel-ip-country": "PK", "cf-ipcountry": "PK", "accept-language": "en-PK" });
    assert.equal(res.status, 200);
    const shown = resolveDisplayPricing(new Headers({ "x-vercel-ip-country": "PK", "accept-language": "en-PK" })).pricing.prices.starter.priceKey;
    assert.equal(calls[0].body.notes && (calls[0].body.notes as { price_key: string }).price_key, shown);
    assert.equal(regionalPricing(null).prices.starter.priceKey, shown, "no trusted country: Tier 1 for display and checkout");
  } finally {
    env.NODE_ENV = was;
  }
});

test("subscribe: unknown plans and intervals are refused before anything is created", async () => {
  const calls = fakeRazorpay();
  for (const body of [{ plan: "enterprise", interval: "month" }, { plan: "pro", interval: "week" }, { plan: "pro" }, null, "x"])
    assert.equal((await sub(body)).status, 400);
  assert.equal(calls.length, 0);
});

test("subscribe: price, plan id and country come from the server; the browser's are ignored", async () => {
  const calls = fakeRazorpay();
  const res = await sub({ plan: "pro", interval: "month", country: "US", priceKey: "pro-t4-usd-month", plan_id: "plan_EVIL", amount: 1 }, "IN");
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { subscriptionId: "sub_1", keyId: "rzp_test_abc" });
  assert.equal(calls[0].url, "https://api.razorpay.com/v1/subscriptions");
  assert.equal(calls[0].body.plan_id, "plan_PROININR0001");
  assert.equal(calls[0].body.total_count, 120);
  assert.deepEqual(calls[0].body.notes, { app: "invoicepdf", user_id: USER_A, plan: "pro", price_key: "pro-in-inr-month" });
  assert.equal(calls[0].body.amount, undefined);
  const r = await row("sub_1");
  assert.deepEqual([r.status, r.plan, r.monthly_page_limit], ["created", "pro", PLANS.pro.monthlyPages]);
});

test("subscribe: refused while the user already has a live plan; signed-out users get 401", async () => {
  const calls = fakeRazorpay();
  await created();
  await db.query("update public.subscriptions set status = 'active'");
  assert.equal((await sub({ plan: "pro", interval: "month" })).status, 409);
  assert.equal(calls.length, 0);
  signInAs(null);
  assert.equal((await sub({ plan: "pro", interval: "month" })).status, 401);
});

test("page limit: no plan gets the free allowance; over it the job is refused; a plan raises it; an ended period doesn't", async () => {
  const queue = createJobQueue(client);
  const doc = async (pages: number) => {
    const id = randomUUID();
    await db.query("insert into public.documents (id, user_id, kind, file_name, storage_path, size_bytes, pages, status) values ($1::uuid, $2::uuid, 'invoice', 'a.pdf', $2::text || '/' || $1::text, 1, $3, 'queued')", [id, USER_A, pages]);
    return id;
  };
  const enqueue = (id: string) => queue.enqueue(USER_A, id).then(() => "ok", (e) => e.sqlState);
  assert.equal(await enqueue(await doc(FREE_MONTHLY_PAGES + 1)), "QP001");
  assert.equal(await enqueue(await doc(FREE_MONTHLY_PAGES)), "ok");
  await created();
  await db.query("update public.subscriptions set status = 'active', current_period_end = now() - interval '1 day'");
  assert.equal(await enqueue(await doc(5)), "QP001", "period over: back to the free allowance");
  await db.query("update public.subscriptions set current_period_end = now() + interval '1 day'");
  assert.equal(await enqueue(await doc(200)), "ok");
  assert.equal(await enqueue(await doc(PLANS.pro.monthlyPages)), "QP001", `${FREE_MONTHLY_PAGES} + 200 + ${PLANS.pro.monthlyPages} > ${PLANS.pro.monthlyPages}`);
  process.env.MONTHLY_PAGE_LIMIT = "100";
  try {
    assert.equal(await enqueue(await doc(1)), "QP001", "the env cap still applies when stricter");
  } finally {
    delete process.env.MONTHLY_PAGE_LIMIT;
  }
});

test("the proxy lets Razorpay reach the webhook without a session; other API routes still need one", async () => {
  const { gate } = await import("../lib/auth.ts");
  assert.deepEqual(gate("/api/webhooks/razorpay", "", false, true, true), { kind: "next" });
  assert.deepEqual(gate("/api/billing/subscribe", "", false, true, true), { kind: "deny", status: 401 });
});

test("cancel: the app's button and the owner command share one path that tells Razorpay and shows \"Cancels on\"", async () => {
  await created();
  await send(delivery("subscription.activated"));
  const calls = fakeRazorpay();
  assert.equal((await cancel.POST()).status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.razorpay.com/v1/subscriptions/sub_A/cancel");
  assert.deepEqual(calls[0].body, { cancel_at_cycle_end: true }, "an active plan keeps its paid period");
  assert.equal((await row() as unknown as SubscriptionRow).cancel_at_period_end, true);
  assert.equal((await cancel.POST()).status, 200);
  assert.equal(calls.length, 1, "a second cancel doesn't call Razorpay again");
  // A later renewal-style webhook (Razorpay still says "active") must not clear the flag.
  await send(delivery("subscription.charged", { at: T0 + 60 }));
  assert.equal((await row() as unknown as SubscriptionRow).cancel_at_period_end, true);

  // Owner command path: same function, any Razorpay caller. Nothing paid yet = ends now.
  await created(USER_B, "sub_B");
  await db.query("update public.subscriptions set status = 'authenticated' where provider_subscription_id = 'sub_B'");
  // If Razorpay refuses, the app doesn't claim it's cancelled.
  await assert.rejects(cancelSubscription(client, await row("sub_B") as unknown as SubscriptionRow, async () => { throw new Error("razorpay down"); }));
  assert.equal((await row("sub_B") as unknown as SubscriptionRow).cancel_at_period_end, false);
  const sent: unknown[] = [];
  await cancelSubscription(client, await row("sub_B") as unknown as SubscriptionRow, async (path, body) => void sent.push(path, body));
  assert.deepEqual(sent, ["/subscriptions/sub_B/cancel", { cancel_at_cycle_end: false }]);
  assert.equal((await row("sub_B") as unknown as SubscriptionRow).cancel_at_period_end, true);
});

test("admin-given plan: grants pages until its end date, cancels without Razorpay, then expires and frees the slot", async () => {
  const end = new Date(Date.now() + 86_400_000).toISOString();
  await db.query("insert into public.subscriptions (user_id, plan, status, provider_subscription_id, provider_plan_id, monthly_page_limit, current_period_end) values ($1, 'business', 'active', 'admin_1', 'admin', 5000, $2)", [USER_A, end]);
  assert.equal(await planPageLimit(client, USER_A), 5000);
  const calls = fakeRazorpay();
  assert.equal((await cancel.POST()).status, 200);
  assert.equal(calls.length, 0, "no Razorpay subscription behind it");
  await db.query("update public.subscriptions set current_period_end = now() - interval '1 second' where provider_subscription_id = 'admin_1'");
  assert.equal(await planPageLimit(client, USER_A), FREE_MONTHLY_PAGES);
  assert.equal((await subscribe.POST(new Request("http://t/api/billing/subscribe", { method: "POST", body: JSON.stringify({ plan: "pro", interval: "month" }) }))).status, 200);
  assert.equal((await row("admin_1")).status, "expired");
});

function topupDelivery(o: { orderId?: string; user?: string; pages?: number; app?: string } = {}) {
  const raw = JSON.stringify({ entity: "event", event: "order.paid", created_at: T0, payload: { order: { entity: {
    id: o.orderId ?? "order_1", amount: 2500, amount_paid: 2500, currency: "USD", notes: { app: o.app ?? "invoicepdf", kind: "topup", user_id: o.user ?? USER_A, pages: o.pages ?? 100 } } } } });
  return { raw, headers: new Headers({ "x-razorpay-signature": sign(raw), "x-razorpay-event-id": randomUUID() }) };
}

test("top-ups: a paid order adds its pages once, in the month it was paid; other apps' orders are ignored", async () => {
  assert.equal((await send(topupDelivery())).result, "applied");
  assert.equal((await send(topupDelivery())).result, "duplicate", "Razorpay retries never double the pages");
  assert.equal((await send(topupDelivery({ orderId: "order_2", app: "other" }))).result, "ignored");
  const paidAt = new Date(T0 * 1000);
  const a = await pageAllowance(client, USER_A, paidAt);
  assert.deepEqual([a.plan, a.topups, a.total], [FREE_MONTHLY_PAGES, 100, FREE_MONTHLY_PAGES + 100]);
  const nextMonth = new Date(Date.UTC(paidAt.getUTCFullYear(), paidAt.getUTCMonth() + 1, 2));
  assert.equal((await pageAllowance(client, USER_A, nextMonth)).topups, 0, "top-ups end with their month");
});

test("top-up: amount, currency and pages come from the server; the browser's are ignored", async () => {
  const calls = fakeRazorpay();
  await created();
  await db.query("update public.subscriptions set status = 'active', current_period_end = now() + interval '10 days'");
  const buy = (body: unknown) => onNetlify("US", () => topup.POST(new Request("http://t/api/billing/topup", { method: "POST", body: JSON.stringify(body), headers: { "x-vercel-ip-country": "PK" } })));
  assert.equal((await buy({ packs: 2, amount: 1, currency: "INR", country: "PK", pages: 99999 })).status, 200);
  assert.deepEqual([calls[0].body.amount, calls[0].body.currency], [5000, "USD"]); // 2 x $25, in cents
  assert.equal((calls[0].body.notes as { pages: number }).pages, 200);
  for (const packs of [0, -1, 0.5, 11, "1"]) assert.equal((await buy({ packs })).status, 400);
  assert.equal(calls.length, 1);
});

test("carry-over: last month's unused plan pages are added once; a plan bought this month carries nothing", async () => {
  await created();
  await db.query("update public.subscriptions set status = 'active', current_period_end = now() + interval '60 days', created_at = now() - interval '70 days'");
  const now = new Date();
  const last = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 10);
  await db.query("insert into public.usage_records (user_id, kind, pages, period_start) values ($1, 'invoice', 100, $2)", [USER_A, last]);
  const a = await pageAllowance(client, USER_A, now);
  assert.deepEqual([a.plan, a.carry, a.total], [350, 250, 600]);
  await db.query("update public.subscriptions set created_at = now()");
  assert.equal((await pageAllowance(client, USER_A, now)).carry, 0);
});

test("the proxy lets API keys reach only the document, statement, upload and export routes", async () => {
  const { apiKeyPath } = await import("../lib/auth.ts");
  for (const ok of ["/api/documents", "/api/documents/abc", "/api/statements", "/api/uploads/x/finalize", "/api/export"]) assert.equal(apiKeyPath(ok), true, ok);
  for (const no of ["/api/api-keys", "/api/team", "/api/billing/subscribe", "/api/documentsX", "/api/account"]) assert.equal(apiKeyPath(no), false, no);
});

test("API keys: only the hash is stored; a live key finds its owner; a revoked or malformed one doesn't", async () => {
  const { apiKeyOwner, bearerKey, createApiKey, listApiKeys, revokeApiKey } = await import("../lib/api-keys.ts");
  const { key, row } = await createApiKey(client(), USER_A, "CI");
  const stored = (await db.query<{ key_hash: string }>("select key_hash from public.api_keys where id = $1", [row.id])).rows[0];
  assert.notEqual(stored.key_hash, key);
  assert.equal(bearerKey(`Bearer ${key}`), key);
  assert.equal(bearerKey("Bearer ipk_short"), null);
  assert.equal(await apiKeyOwner(client(), key), USER_A);
  assert.equal(await apiKeyOwner(client(), key.slice(0, -1) + (key.endsWith("A") ? "B" : "A")), null);
  await revokeApiKey(client(), USER_B, row.id);
  assert.equal(await apiKeyOwner(client(), key), USER_A, "another user can't revoke it");
  await revokeApiKey(client(), USER_A, row.id);
  assert.equal(await apiKeyOwner(client(), key), null);
  assert.deepEqual(await listApiKeys(client(), USER_A), []);
});

/** Runs fn with the Supabase store selected, where billing exists. */
async function onSupabase(fn: () => Promise<void>) {
  process.env.DATA_STORE = "supabase";
  try {
    await fn();
  } finally {
    delete process.env.DATA_STORE;
  }
}

test("deleting an account cancels its plan at Razorpay first; if Razorpay refuses, nothing is deleted", async () => {
  await created();
  await db.query("update public.subscriptions set status = 'active'");
  const deleted: string[] = [];
  const admin = Object.assign(client(), { storage: mockStorage().client.storage, auth: { admin: { deleteUser: async (id: string) => (deleted.push(id), { error: null }) } } });
  await onSupabase(async () => {
    globalThis.fetch = (async () => Response.json({ error: { description: "down" } }, { status: 500 })) as typeof fetch;
    await assert.rejects(deleteAccount(USER_A, admin));
    assert.deepEqual(deleted, []);
    const calls = fakeRazorpay();
    await deleteAccount(USER_A, admin);
    assert.deepEqual(calls.map((c) => c.url), ["https://api.razorpay.com/v1/subscriptions/sub_A/cancel"]);
    assert.deepEqual(deleted, [USER_A]);
  });
});

test("a failed plan stops being shown once a newer plan was used and ended", async () => {
  await onSupabase(async () => {
    await created();
    await db.query("update public.subscriptions set status = 'halted', created_at = now() - interval '9 days'");
    assert.equal((await shownSubscription(USER_A))?.status, "halted");
    await created(USER_A, "sub_B");
    assert.equal((await shownSubscription(USER_A))?.status, "halted", "an unpaid checkout hides nothing");
    await db.query("update public.subscriptions set status = 'active' where provider_subscription_id = 'sub_B'");
    assert.equal((await shownSubscription(USER_A))?.provider_subscription_id, "sub_B");
    await db.query("update public.subscriptions set status = 'cancelled' where provider_subscription_id = 'sub_B'");
    assert.equal(await shownSubscription(USER_A), null);
  });
});

test("a plan given by an admin: checkout opens, it stays until the new plan is paid, and the payment is not refunded", async () => {
  await db.query("insert into public.subscriptions (user_id, plan, status, provider_subscription_id, provider_plan_id, monthly_page_limit, current_period_end) values ($1, 'starter', 'active', 'admin_1', 'admin', 150, now() + interval '30 days')", [USER_A]);
  fakeRazorpay();
  assert.equal((await sub({ plan: "pro", interval: "month" })).status, 200);
  await created();
  undone.length = 0;
  assert.equal((await send(delivery("subscription.authenticated", { status: "authenticated" }))).result, "waiting");
  assert.equal((await row("admin_1")).status, "active", "not paid yet: the given plan stays");
  assert.equal((await send(delivery("subscription.activated"))).result, "applied");
  assert.deepEqual([(await row("admin_1")).status, (await row()).status, (await row()).plan], ["cancelled", "active", "pro"]);
  assert.deepEqual(undone, [], "nothing cancelled or refunded at Razorpay");
});

test("rupee upgrade: checkout opens, and once paid the old plan is cancelled and its unused half refunded, once", async () => {
  const pro = testPlans["pro-bank-in-inr-month"];
  await created(USER_A, "sub_A", pro);
  const start = Math.floor(Date.now() / 1000) - 15 * 86400, end = start + 30 * 86400, now = start + 15 * 86400;
  const charge = (id: string, planId: string, at: number, from: number, notes: object) => {
    const raw = JSON.stringify({ entity: "event", event: "subscription.charged", created_at: at, payload: { subscription: { entity: { id, status: "active", plan_id: planId, current_start: from, current_end: from + 30 * 86400, notes: { app: "invoicepdf", ...notes } } }, payment: { entity: { id: `pay_${id}`, amount: 100_000 } } } });
    return { raw, headers: new Headers({ "x-razorpay-signature": sign(raw), "x-razorpay-event-id": randomUUID() }) };
  };
  assert.equal((await send(charge("sub_A", pro, start, start, {}))).result, "applied");
  const calls = fakeRazorpay();
  const changed = (body: object) => change.POST(new Request("http://t/api/billing/change", { method: "POST", body: JSON.stringify(body) }));
  assert.equal((await changed({ plan: "starter", interval: "month" })).status, 409);
  assert.equal((await sub({ plan: "starter", interval: "month" })).status, 409, "a downgrade can't be bought on top");
  assert.equal(calls.length, 0);
  // From another country: the subscription's own currency and add-on are kept.
  assert.equal((await sub({ plan: "business", interval: "month" }, "US")).status, 200);
  const business = testPlans["business-bank-in-inr-month"];
  assert.equal(calls[0].body.plan_id, business);
  assert.equal((calls[0].body.notes as { replaces: string }).replaces, "sub_A");
  const made: [string, unknown][] = [];
  const deliver = (d: { raw: string; headers: Headers }) => handleWebhook(client, d.raw, d.headers, SECRET, async (path, body) => void made.push([path, body]));
  assert.equal((await row("sub_A")).status, "active", "kept until the new plan is paid");
  for (let i = 0; i < 2; i++) assert.equal((await deliver(charge("sub_1", business, now, now, { replaces: "sub_A" }))).result, "applied");
  assert.deepEqual(made, [["/subscriptions/sub_A/cancel", { cancel_at_cycle_end: false }], ["/payments/pay_sub_A/refund", { amount: 50_000 }]]);
  assert.deepEqual([(await row("sub_A")).status, (await row("sub_1")).status, (await row("sub_1")).plan, end > now], ["cancelled", "active", "business", true]);
});

test("change: a new billing period resets the charges left; the same period leaves them alone", async () => {
  await created(USER_A, "sub_A", testPlans["starter-t1-usd-year"]);
  await db.query("update public.subscriptions set status = 'active', plan = 'starter'");
  const calls = fakeRazorpay();
  const to = async (interval: string) => assert.equal((await change.POST(new Request("http://t/api/billing/change", { method: "POST", body: JSON.stringify({ plan: "business", interval }) }))).status, 200);
  await to("month");
  await to("year");
  assert.deepEqual(calls.map((c) => c.body.remaining_count), [120, undefined]);
});

test("paid twice: the second subscription is cancelled and its charge refunded, once, in any event order", async () => {
  await created();
  await created(USER_A, "sub_B");
  await send(delivery("subscription.activated"));
  undone.length = 0;
  assert.equal((await send(delivery("subscription.activated", { id: "sub_B" }))).result, "duplicate_subscription");
  assert.deepEqual(undone, ["/subscriptions/sub_B/cancel"]);
  assert.equal((await row("sub_B")).status, "cancelled");
  // The charge arrives later, older than what was already seen.
  const raw = JSON.stringify({ entity: "event", event: "subscription.charged", created_at: T0 - 5, payload: {
    subscription: { entity: { id: "sub_B", status: "active", plan_id: "plan_PROININR0001", notes: { app: "invoicepdf" } } }, payment: { entity: { id: "pay_2" } } } });
  const charged = { raw, headers: new Headers({ "x-razorpay-signature": sign(raw), "x-razorpay-event-id": "evt_charge" }) };
  undone.length = 0;
  assert.equal((await send(charged)).result, "duplicate_subscription");
  assert.deepEqual(undone, ["/subscriptions/sub_B/cancel", "/payments/pay_2/refund"]);
  assert.equal((await send(charged)).result, "duplicate", "a redelivery refunds nothing");
  assert.equal(undone.length, 2);
  assert.equal((await row("sub_A")).status, "active", "the first plan is untouched");
});

test("subscribe: a paid earlier checkout refuses a second one; an unpaid one is reused for the same plan, else closed", async () => {
  await created();
  const sent: string[] = [];
  let status = "authenticated";
  globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
    sent.push(`${init?.method} ${String(url).replace("https://api.razorpay.com/v1", "")}`);
    return Response.json({ id: "sub_new", status });
  }) as typeof fetch;
  assert.equal((await sub({ plan: "pro", interval: "month" })).status, 409);
  assert.deepEqual(sent, ["GET /subscriptions/sub_A"]);
  status = "created";
  sent.length = 0;
  assert.equal((await sub({ plan: "pro", interval: "month" })).status, 200);
  assert.deepEqual(sent, ["GET /subscriptions/sub_A"], "same plan: the unpaid checkout is opened again");
  sent.length = 0;
  assert.equal((await sub({ plan: "starter", interval: "month" })).status, 200);
  assert.deepEqual(sent, ["GET /subscriptions/sub_A", "POST /subscriptions/sub_A/cancel", "POST /subscriptions"]);
});

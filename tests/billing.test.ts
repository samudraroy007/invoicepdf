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
import { cancelAllSubscriptions, cancelSubscription, handleWebhook, pageAllowance, periodEndDate, planPageLimit, planPricing, upgradeOffer, verifySignature, type SubscriptionRow } from "../lib/billing.ts";
import { createJobQueue } from "../lib/queue.ts";
import { allRegionalPricing, FREE_MONTHLY_PAGES, PLANS, regionalPricing } from "../lib/pricing.ts";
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
  await db.query("update public.subscriptions set status = 'active', current_period_end = now() - interval '4 days'");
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
  await created(USER_A, "sub_A", "plan_PROT1USD0001");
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

test("rupee upgrade: pays the difference for the days left, starts at once, keeps the renewal date and the add-on", async () => {
  const pro = testPlans["pro-bank-in-inr-month"], business = testPlans["business-bank-in-inr-month"];
  await created(USER_A, "sub_A", pro);
  const start = Math.floor(Date.now() / 1000) - 15 * 86400 - 60, end = start + 30 * 86400, now = Math.floor(Date.now() / 1000);
  await send(delivery("subscription.activated", { planId: pro, at: start, start, end }));
  const calls = fakeRazorpay();
  const changed = (body: object) => change.POST(new Request("http://t/api/billing/change", { method: "POST", body: JSON.stringify(body) }));
  assert.equal((await changed({ plan: "starter", interval: "month" })).status, 409);
  assert.equal((await sub({ plan: "starter", interval: "month" })).status, 409, "a downgrade can't be bought on top");
  assert.equal((await sub({ plan: "business", interval: "year" })).status, 409, "the billing period stays");
  assert.equal(calls.length, 0);
  // From another country: the subscription's own currency and add-on are kept.
  assert.equal((await sub({ plan: "business", interval: "month", shown: 232_500 }, "US")).status, 409, "yesterday's amount");
  assert.equal((await sub({ plan: "business", interval: "month" }, "US")).status, 409, "no amount shown");
  assert.equal(calls.length, 0);
  assert.equal((await sub({ plan: "business", interval: "month", amount: 1, shown: 225_000 }, "US")).status, 200);
  const b = calls[0].body as { plan_id: string; start_at: number; expire_by: number; addons: { item: { amount: number } }[]; notes: { upgrade_of: string } };
  assert.deepEqual([b.plan_id, b.start_at, b.addons[0].item.amount, b.notes.upgrade_of], [business, end, 225_000, "sub_A"], "half of 4,500 for half the month");
  assert.ok(b.expire_by > now && b.expire_by < end);

  const event = (name: string, o: object, notes: object = { upgrade_of: "sub_A" }) => {
    const raw = JSON.stringify({ entity: "event", event: name, created_at: now, payload: { subscription: { entity: { id: "sub_1", plan_id: business, current_start: null, current_end: null, start_at: end, notes: { app: "invoicepdf", ...notes }, ...o } } } });
    return { raw, headers: new Headers({ "x-razorpay-signature": sign(raw), "x-razorpay-event-id": randomUUID() }) };
  };
  assert.equal((await row("sub_A")).status, "active", "kept until the difference is paid");
  undone.length = 0;
  for (let i = 0; i < 2; i++) assert.equal((await send(event("subscription.authenticated", { status: "authenticated" }))).result, "applied");
  assert.deepEqual(undone, ["/subscriptions/sub_A/cancel"]);
  let r = await row("sub_1");
  assert.deepEqual([(await row("sub_A")).status, r.status, r.plan, r.current_period_end.getTime()], ["cancelled", "authenticated", "business", end * 1000]);
  assert.equal(await planPageLimit(client, USER_A) >= PLANS.business.monthlyPages, true, "usable at once");

  // Cancelled before its first renewal: paid for, so it stays until the period ends, then frees the slot.
  const live = (await db.query<SubscriptionRow>("select * from public.subscriptions where provider_subscription_id = 'sub_1'")).rows[0];
  await cancelSubscription(client, live, async () => {});
  assert.equal((await send(event("subscription.cancelled", { status: "cancelled" }))).result, "kept");
  assert.equal(await planPageLimit(client, USER_A) >= PLANS.business.monthlyPages, true);
  await onSupabase(async () => {
    assert.equal((await shownSubscription(USER_A))?.provider_subscription_id, "sub_1");
    await db.query("update public.subscriptions set current_period_end = now() - interval '1 minute' where provider_subscription_id = 'sub_1'");
    assert.equal(await shownSubscription(USER_A), null);
  });
  r = await row("sub_1");
  assert.equal(r.status, "expired");
  assert.equal(await planPageLimit(client, USER_A), FREE_MONTHLY_PAGES);
});

test("upgradeOffer: full difference on day one, a second upgrade only the rest, nothing when cancelling or renewing soon", () => {
  const start = Date.parse("2027-01-01T09:54:17Z"), end = Date.parse("2027-01-31T18:30:00Z");
  const s = (o: Partial<SubscriptionRow> = {}) => ({ plan: "pro", status: "active", provider_plan_id: plans.test["starter-in-inr-month"], cancel_at_period_end: false, current_period_start: new Date(start).toISOString(), current_period_end: new Date(end).toISOString(), ...o }) as SubscriptionRow;
  assert.equal(upgradeOffer(s(), "business", false, start + 3600_000)?.amount, 700_000);
  assert.equal(upgradeOffer(s({ status: "authenticated" }), "pro", false, end - 15 * 86400_000)?.amount, 120_900, "15 of 31 days, whole rupees");
  assert.equal(upgradeOffer(s(), "starter", true, start)?.amount, 129_900, "the add-on alone");
  assert.equal(upgradeOffer(s(), "starter", false, start), null);
  assert.equal(upgradeOffer(s({ cancel_at_period_end: true }), "business", false, start), null);
  assert.equal(upgradeOffer(s(), "business", false, end - 1800_000), null);
  assert.equal(upgradeOffer(s(), "business", false, end - 3000_000), null, "renews within the hour");
  const usd = upgradeOffer(s({ provider_plan_id: plans.test["starter-t1-usd-month"] }), "business", false, start + 3600_000);
  assert.deepEqual([usd?.amount, usd?.currency, usd?.label, usd?.nextLabel], [12_000, "USD", "$120", "$158.99"]);
});

test("a renewal still being collected keeps the plan; a cancelled or given one ends on its date", async () => {
  await created();
  const limit = async (cancelling: boolean, planId = "plan_PROININR0001") => {
    await db.query("update public.subscriptions set status = 'active', current_period_end = now() - interval '1 day', cancel_at_period_end = $1, provider_plan_id = $2", [cancelling, planId]);
    return planPageLimit(client, USER_A);
  };
  assert.equal(await limit(false), PLANS.pro.monthlyPages);
  assert.equal(await limit(true), FREE_MONTHLY_PAGES);
  assert.equal(await limit(false, "admin"), FREE_MONTHLY_PAGES);
});

test("a plan's whole life: Starter, Pro and Business in one month, renewal at full price, a failed payment, then the end", async () => {
  const key = (p: string) => (plans.test as Record<string, string>)[`${p}-in-inr-month`];
  const now = Math.floor(Date.now() / 1000), start = now - 10 * 86400, end = now + 20 * 86400 - 60;
  const event = (name: string, id: string, plan: string, o: object, at: number, of?: string) => {
    const raw = JSON.stringify({ entity: "event", event: name, created_at: at, payload: { subscription: { entity: { id, plan_id: key(plan), notes: { app: "invoicepdf", ...(of && { upgrade_of: of }) }, ...o } } } });
    return send({ raw, headers: new Headers({ "x-razorpay-signature": sign(raw), "x-razorpay-event-id": randomUUID() }) });
  };
  const live = async () => (await db.query<SubscriptionRow>("select * from public.subscriptions where status in ('authenticated', 'active', 'pending')")).rows;
  await created(USER_A, "sub_S", key("starter"));
  await db.query("update public.subscriptions set plan = 'starter', monthly_page_limit = 150");
  await event("subscription.activated", "sub_S", "starter", { status: "active", current_start: start, current_end: end }, start);
  let previous = "sub_S", paid = 199_899;
  for (const plan of ["pro", "business"]) {
    const calls = fakeRazorpay();
    const shown = upgradeOffer((await live())[0], plan as "pro")!.amount;
    assert.equal((await sub({ plan, interval: "month", shown })).status, 200);
    const made = calls.find((c) => c.url.endsWith("/subscriptions"))!.body as { start_at: number; addons: { item: { amount: number } }[] };
    assert.deepEqual([made.addons[0].item.amount, made.start_at], [shown, end], "charged what was shown, renewal date kept");
    paid += shown;
    await db.query("update public.subscriptions set provider_subscription_id = $1 where status = 'created'", [`sub_${plan}`]);
    undone.length = 0;
    assert.equal((await event("subscription.authenticated", `sub_${plan}`, plan, { status: "authenticated", start_at: end }, now, previous)).result, "applied");
    assert.deepEqual(undone, [`/subscriptions/${previous}/cancel`]);
    await event("subscription.cancelled", previous, plan === "pro" ? "starter" : "pro", { status: "cancelled" }, now + 1);
    assert.deepEqual((await live()).map((s) => [s.provider_subscription_id, s.plan]), [[`sub_${plan}`, plan]], "exactly one live plan");
    previous = `sub_${plan}`;
  }
  assert.ok(Math.abs(paid - (199_899 + 700_000 * 20 / 30)) <= 200, `two steps cost the same as one: ${paid}`);
  const next = end + 30 * 86400;
  for (const name of ["subscription.charged", "subscription.activated"]) await event(name, "sub_business", "business", { status: "active", current_start: end, current_end: next, start_at: end }, end, "sub_pro");
  let [s] = await live();
  assert.deepEqual([s.status, s.plan, Date.parse(String(s.current_period_end))], ["active", "business", next * 1000]);
  await event("subscription.pending", "sub_business", "business", { status: "pending" }, next, "sub_pro");
  [s] = await live();
  assert.equal(s.status, "pending");
  assert.ok((await planPageLimit(client, USER_A)) >= PLANS.business.monthlyPages, "kept while Razorpay retries");
  await event("subscription.halted", "sub_business", "business", { status: "halted" }, next + 3 * 86400, "sub_pro");
  assert.equal((await live()).length, 0);
  assert.equal(await planPageLimit(client, USER_A), FREE_MONTHLY_PAGES);
});

test("nobody pays twice: a second upgrade payment, or the old plan renewing after all, is refunded; real payments are not", async () => {
  const key = (p: string) => (plans.test as Record<string, string>)[`${p}-in-inr-month`];
  const now = Math.floor(Date.now() / 1000), start = now - 10 * 86400, end = start + 30 * 86400;
  const posts: string[] = [];
  const event = (name: string, id: string, plan: string, o: object, at: number, of?: string, payment?: string) => {
    const raw = JSON.stringify({ entity: "event", event: name, created_at: at, payload: { subscription: { entity: { id, plan_id: key(plan), notes: { app: "invoicepdf", ...(of && { upgrade_of: of }) }, ...o } }, ...(payment && { payment: { entity: { id: payment } } }) } });
    return handleWebhook(client, raw, new Headers({ "x-razorpay-signature": sign(raw), "x-razorpay-event-id": randomUUID() }), SECRET, async (path, body) => {
      if (body === undefined) return { items: [{ status: "issued", payment_id: null }, { status: "paid", payment_id: "pay_second" }] };
      posts.push(path);
    });
  };
  await created(USER_A, "sub_A", key("pro"));
  await event("subscription.activated", "sub_A", "pro", { status: "active", current_start: start, current_end: end }, start);
  for (const id of ["sub_1", "sub_2"]) await created(USER_A, id, key("business"));
  const paid = { status: "authenticated", start_at: end };
  assert.equal((await event("subscription.authenticated", "sub_1", "business", paid, now, "sub_A")).result, "applied");
  assert.deepEqual(posts.splice(0), ["/subscriptions/sub_A/cancel"]);
  assert.equal((await event("subscription.authenticated", "sub_2", "business", paid, now, "sub_A")).result, "duplicate_subscription");
  assert.deepEqual(posts.splice(0), ["/subscriptions/sub_2/cancel", "/payments/pay_second/refund"]);
  // The first payment of the old plan, delivered very late, is a real one: kept.
  await event("subscription.charged", "sub_A", "pro", { status: "cancelled", current_start: start, current_end: end }, now, undefined, "pay_first");
  assert.deepEqual(posts.splice(0), []);
  // Its renewal, already on its way when it was replaced: given back, even if older than the cancellation.
  await event("subscription.cancelled", "sub_A", "pro", { status: "cancelled" }, end + 60);
  assert.equal((await event("subscription.charged", "sub_A", "pro", { status: "active", current_start: end, current_end: end + 30 * 86400 }, end, undefined, "pay_renewal")).result, "ended_plan_refunded");
  assert.deepEqual(posts.splice(0), ["/payments/pay_renewal/refund", "/subscriptions/sub_A/cancel"]);
  // The new plan's own renewal is kept.
  assert.equal((await event("subscription.charged", "sub_1", "business", { status: "active", current_start: end, current_end: end + 30 * 86400 }, end, "sub_A", "pay_new")).result, "applied");
  assert.deepEqual(posts, []);
  assert.deepEqual([(await row("sub_A")).status, (await row("sub_1")).status, (await row("sub_2")).status], ["cancelled", "active", "cancelled"]);
});

test("every upgrade in every currency, every day: the page's sentence, the prices on the cards and the charge agree", () => {
  const DAY = 86400_000, start = Date.parse("2027-01-01T09:54:17Z");
  const byKey = Object.fromEntries(allRegionalPricing().flatMap((r) => Object.values(r.prices)).flatMap((p) => [p, p.yearly, p.bank, p.bank.yearly].map((v) => [v.priceKey, v])));
  let checked = 0;
  for (const key of Object.keys(byKey)) for (const plan of ["starter", "pro", "business", "api"] as const) for (const bank of [false, true]) {
    const length = (key.endsWith("-year") ? 365 : 30) * DAY + 8 * 3600_000; // Razorpay ends a period at midnight, so never whole days
    const s = { plan: "pro", status: "active", provider_plan_id: (plans.test as Record<string, string>)[key], cancel_at_period_end: false, current_period_start: new Date(start).toISOString(), current_period_end: new Date(start + length).toISOString() } as SubscriptionRow;
    let last = Infinity;
    for (let at = start; at < start + length - 36 * 3600_000; at += DAY) {
      const o = upgradeOffer(s, plan, bank, at);
      if (!o) { assert.equal(last, Infinity); break; }
      const full = Math.round((byKey[o.priceKey].amount - byKey[key].amount) * 100);
      assert.equal(o.nextLabel, byKey[o.priceKey].label);
      if (at === start) assert.equal(o.amount, full, "day one: exactly the difference between the two prices");
      assert.ok(o.amount >= 100 && o.amount % 100 === 0 && o.amount <= last, `${key} to ${o.priceKey}: never more than the day before`);
      assert.ok(Math.abs(o.amount - full * (start + length - at) / length) <= full / (length / DAY) + 100, "never more than a day out");
      last = o.amount;
      checked++;
    }
  }
  assert.ok(checked > 5000, String(checked));
});

test("a page showing another country's prices is refused, and a paid plan's prices and top-ups stay in its own currency", async () => {
  const calls = fakeRazorpay();
  const us = regionalPricing("US").prices.pro.priceKey, india = regionalPricing("IN").prices.pro.priceKey;
  assert.equal((await sub({ plan: "pro", interval: "month", shown: us }, "IN")).status, 409);
  assert.equal(calls.length, 0);
  assert.equal((await sub({ plan: "pro", interval: "month", shown: india }, "IN")).status, 200);
  assert.equal(planPricing({ provider_plan_id: plans.test["pro-bank-in-inr-year"] })?.currency, "INR");
  assert.equal(planPricing({ provider_plan_id: plans.test["pro-t3-usd-month"] })?.prices.pro.priceKey, "pro-t3-usd-month");
  assert.equal(planPricing({ provider_plan_id: "admin" }), null);
  // Midnight on Feb 1 in India.
  const on = (key: string) => periodEndDate({ provider_plan_id: (plans.test as Record<string, string>)[key] ?? key, current_period_end: "2027-01-31T18:30:00Z" });
  assert.deepEqual([on("pro-in-inr-month"), on("pro-t1-usd-month"), on("admin"), periodEndDate(null)], ["Feb 1, 2027", "Jan 31, 2027", "Jan 31, 2027", null]);
  await db.query("update public.subscriptions set status = 'active', provider_plan_id = $1, current_period_end = now() + interval '9 days'", [plans.test["pro-gb-gbp-month"]]);
  calls.length = 0;
  assert.equal((await onNetlify("US", () => topup.POST(new Request("http://t/api/billing/topup", { method: "POST", body: JSON.stringify({ packs: 2 }) })))).status, 200);
  assert.deepEqual([calls[0].body.amount, calls[0].body.currency], [4000, "GBP"]);
});

test("change: only switches for the next renewal, where Razorpay allows them; a new billing period resets the charges left", async () => {
  await created(USER_A, "sub_A", testPlans["business-t1-usd-year"]);
  await db.query("update public.subscriptions set status = 'active', plan = 'business'");
  const calls = fakeRazorpay();
  const to = async (plan: string, interval: string) => (await change.POST(new Request("http://t/api/billing/change", { method: "POST", body: JSON.stringify({ plan, interval }) }))).status;
  assert.equal(await to("starter", "month"), 200);
  assert.equal(await to("starter", "year"), 200);
  assert.deepEqual(calls.map((c) => [c.body.remaining_count, c.body.schedule_change_at]), [[120, "cycle_end"], [undefined, "cycle_end"]]);
  assert.equal(await to("api", "year"), 409, "an upgrade is bought, never charged to the saved card");
  await db.query("update public.subscriptions set status = 'authenticated'");
  assert.equal(await to("starter", "year"), 409, "not started yet");
  await db.query("update public.subscriptions set status = 'active', provider_plan_id = $1", [testPlans["business-in-inr-month"]]);
  assert.equal(await to("starter", "month"), 409, "paid in rupees");
  assert.equal(calls.length, 2);
});

test("an upgrade ends the same way whatever order Razorpay's messages come in, repeated or at the same moment", async () => {
  const key = (p: string) => (plans.test as Record<string, string>)[`${p}-t1-usd-month`];
  const now = Math.floor(Date.now() / 1000), start = now - 10 * 86400, end = start + 30 * 86400;
  const make = (name: string, id: string, plan: string, o: object, payment?: string) => JSON.stringify({ entity: "event", event: name, created_at: now, payload: { subscription: { entity: { id, plan_id: key(plan), notes: { app: "invoicepdf", ...(id === "sub_up" && { upgrade_of: "sub_A" }) }, ...o } }, ...(payment && { payment: { entity: { id: payment } } }) } });
  const up = { status: "authenticated", start_at: end, current_start: null, current_end: null };
  const messages = [
    make("subscription.authenticated", "sub_up", "business", up),
    make("subscription.charged", "sub_up", "business", up, "pay_difference"),
    make("subscription.cancelled", "sub_A", "pro", { status: "cancelled", current_start: start, current_end: end }),
  ];
  const orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0], [0, 0, 1, 1, 2, 2], [2, 1, 0, 2, 1, 0]];
  for (const together of [false, true]) for (const order of orders) {
    await db.exec("delete from public.billing_events; delete from public.subscriptions;");
    await created(USER_A, "sub_A", key("pro"));
    await db.query("update public.subscriptions set status = 'active', current_period_start = to_timestamp($1), current_period_end = to_timestamp($2), last_event_at = to_timestamp($1)", [start, end]);
    await created(USER_A, "sub_up", key("business"));
    await db.query("update public.subscriptions set plan = 'business', monthly_page_limit = $1 where provider_subscription_id = 'sub_up'", [PLANS.business.monthlyPages]);
    const posts: string[] = [];
    const one = (raw: string) => handleWebhook(client, raw, new Headers({ "x-razorpay-signature": sign(raw), "x-razorpay-event-id": randomUUID() }), SECRET, async (path) => void posts.push(path));
    if (together) await Promise.all(order.map((i) => one(messages[i])));
    else for (const i of order) await one(messages[i]);
    const where = `${together ? "together" : "in order"} ${order}`;
    const r = await row("sub_up");
    assert.deepEqual([(await row("sub_A")).status, r.status, r.plan, r.current_period_end.getTime()], ["cancelled", "authenticated", "business", end * 1000], where);
    assert.deepEqual(posts.filter((p) => p.includes("refund") || p.includes("sub_up")), [], `${where}: a real payment is never refunded, the new plan never cancelled`);
    assert.ok((await planPageLimit(client, USER_A)) >= PLANS.business.monthlyPages, where);
  }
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

test("downgrade journeys: dollars book it for the renewal, rupees cancel and choose again; the bigger plan is never lost early", async () => {
  const P = plans.test as Record<string, string>, day = 86400, t = Math.floor(Date.now() / 1000);
  const posts: string[] = [];
  const event = (name: string, id: string, planId: string, o: object, at: number, payment?: string) => {
    const raw = JSON.stringify({ entity: "event", event: name, created_at: at, payload: { subscription: { entity: { id, plan_id: planId, notes: { app: "invoicepdf" }, ...o } }, ...(payment && { payment: { entity: { id: payment } } }) } });
    return handleWebhook(client, raw, new Headers({ "x-razorpay-signature": sign(raw), "x-razorpay-event-id": randomUUID() }), SECRET, async (path) => void posts.push(path));
  };
  const has = async (id: string) => { const r = await row(id); return [r.status, r.plan, r.monthly_page_limit]; };
  const setPeriod = (from: number, to: number) => db.query("update public.subscriptions set current_period_start = to_timestamp($1), current_period_end = to_timestamp($2) where status = 'active'", [from, to]);
  const big = PLANS.business.monthlyPages, small = PLANS.starter.monthlyPages;

  // Every smaller choice in dollars: another plan, another billing period, without the add-on.
  for (const [body, target] of [
    [{ plan: "starter", interval: "month" }, "starter-bank-t1-usd-month"], [{ plan: "pro", interval: "year" }, "pro-bank-t1-usd-year"],
    [{ plan: "business", interval: "year" }, "business-bank-t1-usd-year"], [{ plan: "business", interval: "month", bank: false }, "business-t1-usd-month"],
  ] as const) {
    await db.exec("delete from public.billing_events; delete from public.subscriptions;");
    const from = P["business-bank-t1-usd-month"], to = P[target], start = t - 10 * day, end = t + 20 * day;
    await created(USER_A, "sub_A", from);
    await event("subscription.activated", "sub_A", from, { status: "active", current_start: start, current_end: end }, start);
    await db.query("update public.subscriptions set plan = 'business', monthly_page_limit = $1", [big]);
    const calls = fakeRazorpay();
    assert.equal((await change.POST(new Request("http://t/api/billing/change", { method: "POST", body: JSON.stringify(body) }))).status, 200, target);
    assert.deepEqual([calls.length, calls[0].body.plan_id, calls[0].body.schedule_change_at], [1, to, "cycle_end"], target);
    // Whichever plan the booking message names, nothing changes before the renewal.
    for (const named of [from, to]) await event("subscription.updated", "sub_A", named, { status: "active", current_start: start, current_end: end }, t);
    assert.deepEqual(await has("sub_A"), ["active", "business", big], target);
    assert.equal((await db.query<{ provider_plan_id: string }>("select provider_plan_id from public.subscriptions")).rows[0].provider_plan_id, from, "add-on and period too");
    await event("subscription.charged", "sub_A", to, { status: "active", current_start: end, current_end: end + 30 * day }, end, "pay_2");
    const r = (await db.query<SubscriptionRow>("select * from public.subscriptions")).rows[0];
    assert.deepEqual([r.provider_plan_id, r.plan, r.monthly_page_limit], [to, body.plan, PLANS[body.plan].monthlyPages], `${target} from the renewal`);
  }
  assert.deepEqual(posts, []);

  // Rupees: cancel, keep it to the last day, then choose again, even if Razorpay's message is late.
  await db.exec("delete from public.billing_events; delete from public.subscriptions;");
  const inr = P["business-in-inr-month"];
  await created(USER_A, "sub_R", inr);
  await db.query("update public.subscriptions set plan = 'business', monthly_page_limit = $1, status = 'active'", [big]);
  await setPeriod(t - 10 * day, t + 20 * day);
  let calls = fakeRazorpay();
  assert.equal((await change.POST(new Request("http://t/api/billing/change", { method: "POST", body: JSON.stringify({ plan: "starter", interval: "month" }) }))).status, 409);
  assert.equal((await cancel.POST()).status, 200);
  assert.deepEqual(calls.map((c) => c.body), [{ cancel_at_cycle_end: true }]);
  assert.ok((await planPageLimit(client, USER_A)) >= big, "kept after cancelling");
  assert.equal((await sub({ plan: "starter", interval: "month" })).status, 409, "not while the paid plan runs");
  await setPeriod(t - 30 * day, t - 60);
  assert.equal(await planPageLimit(client, USER_A), FREE_MONTHLY_PAGES);
  calls = fakeRazorpay();
  assert.equal((await sub({ plan: "starter", interval: "month" })).status, 200, "at once when it ends");
  await event("subscription.activated", "sub_1", P["starter-in-inr-month"], { status: "active", current_start: t, current_end: t + 30 * day }, t);
  assert.deepEqual(await has("sub_1"), ["active", "starter", small]);
  await event("subscription.cancelled", "sub_R", inr, { status: "cancelled" }, t + 5);
  assert.deepEqual([(await has("sub_1"))[0], (await has("sub_R"))[0]], ["active", "cancelled"], "the late message touches only the old plan");
  // Razorpay charges the old plan again all the same: given back.
  await event("subscription.charged", "sub_R", inr, { status: "active", current_start: t - 60, current_end: t + 30 * day }, t, "pay_wrong");
  assert.deepEqual(posts, ["/payments/pay_wrong/refund", "/subscriptions/sub_R/cancel"]);
  assert.deepEqual(await has("sub_1"), ["active", "starter", small]);
});

test("pay clicked twice at the same moment, or in two tabs: only one checkout stays payable", async () => {
  const P = plans.test as Record<string, string>;
  /** Razorpay with a memory: which subscriptions can still be paid. */
  const shop = () => {
    const subs = new Map<string, string>();
    globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
      const [, , id, action] = String(url).replace("https://api.razorpay.com/v1", "").split("/");
      if (action === "cancel") subs.set(id, "cancelled");
      else if (!id) { const made = `sub_${randomUUID()}`; subs.set(made, "created"); return Response.json({ id: made, status: "created" }); }
      if (init?.method === "GET" || action) return Response.json({ id, status: subs.get(id) });
      return Response.json({}, { status: 400 });
    }) as typeof fetch;
    return subs;
  };
  const payable = (subs: Map<string, string>) => [...subs].filter(([, s]) => s === "created").map(([id]) => id);
  for (const upgrade of [false, true]) for (let round = 0; round < 10; round++) {
    await db.exec("delete from public.billing_events; delete from public.subscriptions;");
    if (upgrade) {
      await created(USER_A, "sub_A", P["pro-in-inr-month"]);
      await db.query("update public.subscriptions set status = 'active', current_period_start = now() - interval '15 days', current_period_end = now() + interval '15 days' - interval '1 minute'");
    }
    const subs = shop();
    const body = { plan: "business", interval: "month", ...(upgrade && { shown: 225_000 }) };
    const answers = await Promise.all([sub(body), sub(body), sub(body)]);
    const opened = (await Promise.all(answers.filter((r) => r.status === 200).map((r) => r.json()))).map((j) => j.subscriptionId);
    assert.equal(payable(subs).length, 1, `${upgrade ? "upgrade" : "new plan"}: one payable checkout, got ${payable(subs).length}`);
    assert.ok(opened.includes(payable(subs)[0]), "and it is one the customer was shown");
    // Another click later: still one.
    assert.equal((await sub(body)).status, 200);
    assert.equal(payable(subs).length, 1);
  }
});

test("cancelled, but the bank was already collecting: the money goes back and no plan restarts, whichever message comes first", async () => {
  const key = (plans.test as Record<string, string>)["pro-in-inr-month"], day = 86400, t = Math.floor(Date.now() / 1000);
  for (const order of [["charged", "activated"], ["activated", "charged"]]) {
    await db.exec("delete from public.billing_events; delete from public.subscriptions;");
    await created(USER_A, "sub_A", key);
    await db.query("update public.subscriptions set status = 'active', cancel_at_period_end = true, current_period_start = to_timestamp($1), current_period_end = to_timestamp($2)", [t - 30 * day, t - 60]);
    const posts: string[] = [];
    for (const name of order) {
      const raw = JSON.stringify({ event: `subscription.${name}`, created_at: t, payload: { subscription: { entity: { id: "sub_A", status: "active", plan_id: key, current_start: t - 60, current_end: t + 30 * day, notes: { app: "invoicepdf" } } }, ...(name === "charged" && { payment: { entity: { id: "pay_late" } } }) } });
      await handleWebhook(client, raw, new Headers({ "x-razorpay-signature": sign(raw), "x-razorpay-event-id": randomUUID() }), SECRET, async (path) => void posts.push(path));
    }
    assert.deepEqual(posts.sort(), ["/payments/pay_late/refund", "/subscriptions/sub_A/cancel"], order.join());
    assert.equal(await planPageLimit(client, USER_A), FREE_MONTHLY_PAGES, order.join());
  }
});

test("deleting an account also closes payment windows left open, and an unknown one doesn't block it", async () => {
  await created(USER_A, "sub_open");
  await created(USER_A, "sub_gone");
  const closed: string[] = [];
  await cancelAllSubscriptions(client, USER_A, async (path) => {
    closed.push(path);
    if (path.includes("sub_gone")) throw Object.assign(new Error("x"), { status: 400, description: "Subscription is not cancellable in expired status." });
  });
  assert.deepEqual(closed.sort(), ["/subscriptions/sub_gone/cancel", "/subscriptions/sub_open/cancel"]);
  await assert.rejects(cancelAllSubscriptions(client, USER_A, async () => { throw Object.assign(new Error("down"), { status: 502 }); }), "Razorpay down: nothing is deleted");
});

test("unused top-up pages carry over one month, like plan pages; used ones don't", async () => {
  const now = new Date(), month = (n: number) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + n, 1)).toISOString().slice(0, 10);
  await created();
  await db.query("update public.subscriptions set status = 'active', current_period_end = now() + interval '20 days', created_at = now() - interval '70 days'");
  await db.query("insert into public.page_topups (user_id, provider_order_id, pages, amount, currency, period_start) values ($1, 'order_1', 100, 1299, 'INR', $2)", [USER_A, month(-1)]);
  await db.query("insert into public.usage_records (user_id, kind, pages, period_start) values ($1, 'invoice', 380, $2)", [USER_A, month(-1)]);
  assert.deepEqual(await pageAllowance(client, USER_A, now), { plan: 350, carry: 70, topups: 0, total: 420 });
  await db.query("insert into public.usage_records (user_id, kind, pages, period_start) values ($1, 'invoice', 80, $2)", [USER_A, month(-1)]);
  assert.equal((await pageAllowance(client, USER_A, now)).carry, 0);
});

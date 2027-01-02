// Missed Razorpay webhooks: the re-check applies them once, through the webhook's code. Real migrations on PGlite;
// Razorpay is a fake. Never the network or a real account.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { before, beforeEach, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { handleWebhook } from "../lib/billing.ts";
import { recheckPayments } from "../lib/payment-recheck.ts";
import { PLANS } from "../lib/pricing.ts";
import { migrate } from "./pglite.ts";
import { pgrest } from "./postgrest.ts";
import { USER_A, USER_B } from "./supabase-server-stub.mjs";

const db = new PGlite();
const client = () => pgrest(db);
const notes = { app: "invoicepdf", user_id: USER_A };
const S = () => Math.floor(Date.now() / 1000);

let remote: Record<string, Record<string, unknown>>; // subscriptions as Razorpay has them
let invoices: Record<string, unknown[]>;
let orders: Record<string, unknown>[];
let calls: string[];
const api = async (method: string, path: string) => {
  calls.push(`${method} ${path.split("&")[0]}`);
  if (path.startsWith("/orders?")) {
    const q = new URLSearchParams(path.split("?")[1]);
    return { items: orders.slice(Number(q.get("skip")), Number(q.get("skip")) + Number(q.get("count"))) };
  }
  if (path.startsWith("/invoices?")) return { items: invoices[path.split("=")[1]] ?? [] };
  const id = path.split("/")[2];
  if (method === "GET") {
    if (!remote[id]) throw Object.assign(new Error("Razorpay error 400"), { status: 400 });
    return { id, plan_id: "plan_X", notes, ...remote[id] };
  }
  return {};
};
const run = () => recheckPayments(client, api);
const add = (id: string, status = "created", age = "10 minutes", user = USER_A) =>
  db.query(`insert into public.subscriptions (user_id, plan, status, provider_subscription_id, provider_plan_id, monthly_page_limit, created_at) values ($1, 'pro', $2, $3, 'plan_X', $4, now() - interval '${age}')`, [user, status, id, PLANS.pro.monthlyPages]);
const status = async (id: string) => (await db.query<{ status: string }>("select status from public.subscriptions where provider_subscription_id = $1", [id])).rows[0].status;
const live = () => ({ status: "active", paid_count: 1, current_start: S(), current_end: S() + 30 * 86400 });
const order = (id: string, o: object = {}) => ({ id, status: "paid", amount: 2500, amount_paid: 2500, currency: "USD", notes: { ...notes, kind: "topup", pages: 100 }, ...o });
const topups = async () => (await db.query<{ provider_order_id: string; pages: number }>("select provider_order_id, pages from public.page_topups")).rows;

before(async () => {
  await migrate(db);
  await db.query("insert into auth.users (id) values ($1), ($2)", [USER_A, USER_B]);
});
beforeEach(async () => {
  await db.exec("delete from public.billing_events; delete from public.subscriptions; delete from public.audit_logs; delete from public.page_topups;");
  [remote, invoices, orders, calls] = [{}, {}, [], []];
});

test("a paid subscription whose webhook never came is activated once; the late webhook then changes nothing", async () => {
  await add("sub_A");
  remote.sub_A = live();
  invoices.sub_A = [{ status: "paid", payment_id: "pay_1" }];
  assert.equal(await run(), 1);
  assert.equal(await status("sub_A"), "active");
  assert.equal(await run(), 0, "nothing left to fix");
  assert.equal((await db.query("select 1 from public.audit_logs where action = 'subscription.activated'")).rows.length, 1);

  const raw = JSON.stringify({ event: "subscription.authenticated", created_at: S() - 300, payload: { subscription: { entity: { id: "sub_A", status: "authenticated", notes } } } });
  const headers = new Headers({ "x-razorpay-signature": createHmac("sha256", "s").update(raw).digest("hex"), "x-razorpay-event-id": "evt_late" });
  assert.equal((await handleWebhook(client, raw, headers, "s", async () => ({}))).result, "stale");
  assert.equal(await status("sub_A"), "active");
});

test("two re-checks at the same moment activate once and leave one audit row", async () => {
  await add("sub_A", "authenticated");
  remote.sub_A = live();
  await Promise.all([run(), run()]);
  assert.equal(await status("sub_A"), "active");
  assert.equal((await db.query("select 1 from public.billing_events")).rows.length, 1);
});

test("unpaid, brand new, old and unknown checkouts: nothing is granted and nothing counts as fixed", async () => {
  await add("sub_open");
  await add("sub_new", "created", "1 minute");
  await add("sub_old", "created", "8 days");
  await add("sub_gone"); // made with test keys: Razorpay answers 400
  await add("sub_closed");
  Object.assign(remote, { sub_open: { status: "created" }, sub_new: live(), sub_old: live(), sub_closed: { status: "cancelled", paid_count: 0 } });
  assert.equal(await run(), 0);
  assert.deepEqual(await Promise.all(["sub_open", "sub_new", "sub_old", "sub_gone", "sub_closed"].map(status)), ["created", "created", "created", "created", "cancelled"]);
  assert.ok(!calls.some((c) => /sub_new|sub_old/.test(c)));
});

test("a missed second payment is cancelled and refunded, once; the first plan stays", async () => {
  await add("sub_A", "active");
  await add("sub_B");
  remote.sub_B = live();
  invoices.sub_B = [{ status: "issued", payment_id: null }, { status: "paid", payment_id: "pay_2" }];
  assert.equal(await run(), 1);
  assert.equal(await run(), 0);
  assert.deepEqual(calls.filter((c) => c.startsWith("POST")), ["POST /subscriptions/sub_B/cancel", "POST /payments/pay_2/refund"]);
  assert.deepEqual([await status("sub_A"), await status("sub_B")], ["active", "cancelled"]);
});

test("a database failure while applying leaves the payment to be fixed by the next run", async () => {
  await add("sub_A");
  remote.sub_A = live();
  await db.exec("alter table public.subscriptions rename column last_event_at to x");
  await run().catch(() => {});
  await db.exec("alter table public.subscriptions rename column x to last_event_at");
  assert.equal(await status("sub_A"), "created");
  assert.equal(await run(), 1);
  assert.equal(await status("sub_A"), "active");
});

test("a paid top-up that added no pages adds them once; unpaid orders and other apps' orders never do", async () => {
  orders = [
    ...Array.from({ length: 100 }, (_, i) => order(`order_other${i}`, { notes: { app: "lilcosmo", kind: "topup", user_id: USER_A, pages: 9 } })), // a full first page
    order("order_1"), order("order_unpaid", { status: "created" }), order("order_none", { notes: [] }), order("order_bad", { notes: { ...notes, kind: "topup", pages: 0 } }),
  ];
  assert.equal(await run(), 1);
  assert.equal(await run(), 0);
  assert.deepEqual(await topups(), [{ provider_order_id: "order_1", pages: 100 }]);
  assert.equal((await db.query<{ p: string }>("select to_char(period_start, 'YYYY-MM') as p from public.page_topups")).rows[0].p, new Date().toISOString().slice(0, 7), "usable now");
});

test("Razorpay being down for top-ups doesn't stop subscriptions being fixed", async () => {
  await add("sub_A");
  remote.sub_A = live();
  assert.equal(await recheckPayments(client, async (m, p) => { if (p.startsWith("/orders")) throw new Error("down"); return api(m, p); }), 1);
  assert.equal(await status("sub_A"), "active");
});

test("a paid upgrade whose webhook never came: switched once, renewal date kept; cancelled later, it stays until then", async () => {
  await add("sub_old", "active", "9 days");
  await db.query("update public.subscriptions set current_period_start = now() - interval '9 days', current_period_end = now() + interval '21 days'");
  await add("sub_up");
  const start_at = S() + 21 * 86400;
  remote.sub_up = { status: "authenticated", paid_count: 0, current_start: null, current_end: null, start_at, notes: { ...notes, upgrade_of: "sub_old" } };
  assert.equal(await run(), 1);
  assert.deepEqual([await status("sub_old"), await status("sub_up")], ["cancelled", "authenticated"]);
  assert.ok(calls.includes("POST /subscriptions/sub_old/cancel"));
  const row = async () => (await db.query<{ current_period_end: Date; cancel_at_period_end: boolean }>("select * from public.subscriptions where provider_subscription_id = 'sub_up'")).rows[0];
  assert.equal((await row()).current_period_end.getTime(), start_at * 1000);
  assert.equal(await run(), 0, "nothing left to fix");
  await db.query("update public.subscriptions set created_at = now() - interval '1 day' where provider_subscription_id = 'sub_up'");
  remote.sub_up.status = "cancelled";
  await run();
  await run();
  assert.deepEqual([await status("sub_up"), (await row()).cancel_at_period_end], ["authenticated", true]);
});

test("renewals whose message never came: paid, failed and ended ones are all found, each month anew; one still being collected is left alone", async () => {
  const day = 86400;
  const due = (ago: string) => db.query(`update public.subscriptions set current_period_start = now() - interval '31 days', current_period_end = now() - interval '${ago}'`);
  const end = async () => (await db.query<{ current_period_end: Date }>("select current_period_end from public.subscriptions where provider_subscription_id = 'sub_A'")).rows[0].current_period_end.getTime() / 1000;
  await add("sub_A", "active", "90 days");
  await due("2 hours");
  const was = Math.floor(await end());
  remote.sub_A = { status: "active", paid_count: 1, current_start: was - 30 * day, current_end: was };
  assert.equal(await run(), 0, "still being collected");
  assert.equal(await status("sub_A"), "active");
  for (let month = 2; month <= 3; month++) {
    await due("2 hours");
    const next = Math.floor(await end()) + 30 * day;
    remote.sub_A = { status: "active", paid_count: month, current_start: next - 30 * day, current_end: next };
    invoices.sub_A = [{ status: "paid", payment_id: `pay_${month}` }];
    assert.equal(await run(), 1, `month ${month}`);
    assert.equal(await end(), next);
    assert.equal(await run(), 0);
  }
  assert.ok(!calls.some((c) => c.includes("refund")), "a real renewal is never refunded");
  for (const outcome of ["halted", "cancelled"]) {
    await db.query("update public.subscriptions set status = 'active'");
    await due("3 hours");
    remote.sub_A = { ...remote.sub_A, status: outcome, current_end: was };
    await run();
    assert.equal(await status("sub_A"), outcome);
  }
});

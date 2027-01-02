// Razorpay subscriptions: plan lookup, entitlements and the webhook. Framework-neutral (no Next.js or server-only import)
// because lib/queue.ts, which standalone workers load, reads the page limit from here. Callers pass the service-role client.
// Only a signature-verified webhook, or the re-check that asks Razorpay itself (lib/payment-recheck.ts), changes a
// subscription's status, plan or period (docs/architecture.md, Billing).
import { createHmac, timingSafeEqual } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { alert } from "./alert.ts";
import { FREE_MONTHLY_PAGES, PLAN_IDS, PLANS, type PlanId } from "./pricing.ts";
import plans from "./razorpay-plans.json" with { type: "json" };
import { toRepoError } from "./repo/errors.ts";

/** Tag on everything this app creates in the Razorpay account, which is shared with another project. */
export const APP_TAG = "invoicepdf";
export type Interval = "month" | "year";
type Mode = keyof typeof plans;

/** Statuses that count as "has a plan": subscribe refuses a second one (subscriptions_one_live_per_user). */
export const LIVE_STATUSES = ["authenticated", "active", "pending"] as const;
/** Statuses shown as the current plan on the billing page. */
const isLive = (status: string | undefined) => (LIVE_STATUSES as readonly string[]).includes(status ?? "");
export const SHOWN_STATUSES = [...LIVE_STATUSES, "halted", "paused"] as const;
/** Razorpay charges a subscription for at most 10 years. */
export const TOTAL_COUNT: Record<Interval, number> = { month: 120, year: 10 };
/** provider_plan_id of a plan an admin gave by hand (admin hub): no Razorpay subscription behind it, ends at current_period_end. */
export const MANUAL_PLAN_ID = "admin";
const STATUSES = new Set(["created", "authenticated", "active", "pending", "halted", "cancelled", "completed", "expired", "paused"]);

export type SubscriptionRow = {
  id: string; user_id: string; plan: PlanId; status: string; provider_subscription_id: string; provider_plan_id: string;
  monthly_page_limit: number; current_period_start: string | null; current_period_end: string | null;
  cancel_at_period_end: boolean; last_event_at: string | null; created_at: string;
};

export const modeOf = (keyId: string | undefined): Mode | null =>
  keyId?.startsWith("rzp_test_") ? "test" : keyId?.startsWith("rzp_live_") ? "live" : null;

/** The Razorpay plan id for a priceKey in the key's mode (test or live), or null when the plan script hasn't run. */
export function providerPlanId(priceKey: string, keyId: string | undefined): string | null {
  const mode = modeOf(keyId);
  return (mode && (plans[mode] as Record<string, string>)[priceKey]) || null;
}

/** Reverse lookup: which priceKey (and so plan, interval and add-on) a Razorpay plan id is, in either mode. */
export function priceKeyOf(planId: string): { priceKey: string; plan: PlanId; interval: Interval; bank: boolean } | null {
  for (const section of Object.values(plans) as Record<string, string>[]) {
    const priceKey = Object.keys(section).find((k) => section[k] === planId);
    const plan = priceKey?.split("-")[0] as PlanId | undefined;
    if (priceKey && plan && PLAN_IDS.includes(plan)) return { priceKey, plan, interval: priceKey.endsWith("-year") ? "year" : "month", bank: priceKey.startsWith(`${plan}-bank-`) };
  }
  return null;
}

type CurrentPlan = NonNullable<ReturnType<typeof priceKeyOf>>;
/** The price key for `plan` in the region and currency of the current subscription. */
export const samePriceRegion = (current: CurrentPlan, plan: PlanId, bank: boolean, interval: Interval) => {
  const region = current.priceKey.slice(current.plan.length + 1, current.priceKey.lastIndexOf("-")).replace(/^bank-/, ""); // e.g. "in-inr"
  return `${plan}${bank ? "-bank" : ""}-${region}-${interval}`;
};
/** Costs more: a bigger plan, or the bank add-on added to the same plan. */
export const isUpgrade = (current: CurrentPlan, plan: PlanId, bank: boolean) =>
  PLAN_IDS.indexOf(plan) > PLAN_IDS.indexOf(current.plan) || (plan === current.plan && bank && !current.bank);
/** Razorpay can't change a subscription paid by an Indian card, UPI or bank mandate: an upgrade buys a new one that replaces it. */
export const mustReplace = (current: CurrentPlan) => current.priceKey.includes("-in-inr-");

/** X-Razorpay-Signature: hex HMAC-SHA256 of the raw body with the webhook secret, compared in constant time. */
export function verifySignature(raw: string, signature: string | null, secret: string | undefined): boolean {
  if (!signature || !secret) return false;
  const expected = Buffer.from(createHmac("sha256", secret).update(raw).digest("hex"));
  const got = Buffer.from(signature);
  return got.length === expected.length && timingSafeEqual(got, expected);
}

async function rows<T>(op: string, q: PromiseLike<{ data: unknown; error: unknown }>): Promise<T[]> {
  const r = await q;
  if (r.error) throw toRepoError(op, r.error);
  return (r.data ?? []) as T[];
}

/** The user's newest subscription in one of `statuses`, or null. */
export async function findSubscription(client: () => SupabaseClient, userId: string, statuses: readonly string[]) {
  // No webhook ends an admin-given plan, so close it here once its end date passes; it then frees the one-live-plan slot.
  const done = await client().from("subscriptions").update({ status: "expired" })
    .eq("user_id", userId).eq("provider_plan_id", MANUAL_PLAN_ID).in("status", [...LIVE_STATUSES]).lt("current_period_end", new Date().toISOString());
  if (done.error) throw toRepoError("expire_manual_plan", done.error);
  const [row] = await rows<SubscriptionRow>("find_subscription", client().from("subscriptions").select("*")
    .eq("user_id", userId).in("status", [...statuses]).order("created_at", { ascending: false }).limit(1));
  return row ?? null;
}

/**
 * The subscription that grants access now: active with its period not yet over, or pending (Razorpay is retrying a
 * failed renewal, so access continues until it halts).
 */
export async function entitledSubscription(client: () => SupabaseClient, userId: string, now = new Date()) {
  const list = await rows<SubscriptionRow>("entitled_subscription", client().from("subscriptions").select("*")
    .eq("user_id", userId).in("status", ["active", "pending"]).order("created_at", { ascending: false }).limit(5));
  return list.find((s) => s.status === "pending" || (s.current_period_end !== null && Date.parse(s.current_period_end) > now.getTime())) ?? null;
}

/** First day of the UTC month `offset` months from `now`, as YYYY-MM-DD (usage_records.period_start). */
const monthStart = (now: Date, offset = 0) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1)).toISOString().slice(0, 10);

/**
 * This UTC month's pages: the plan's (or the free) allowance, plus last month's unused plan pages (paid plans that
 * were already live last month), plus top-ups bought this month.
 * shortcut: carry-over assumes last month's allowance was today's plan and reaches back one month only (no compounding); store monthly allowances if plans change mid-month often.
 * shortcut: sums rows in JS (PostgREST returns at most 1000 rows); move to a SQL sum if anyone has 1000+ documents or top-ups a month.
 */
export async function pageAllowance(client: () => SupabaseClient, userId: string, now = new Date()) {
  const sub = await entitledSubscription(client, userId, now);
  const plan = sub?.monthly_page_limit ?? FREE_MONTHLY_PAGES;
  const sum = async (table: "usage_records" | "page_topups", period: string) =>
    (await rows<{ pages: number }>(`sum_${table}`, client().from(table).select("pages").eq("user_id", userId).eq("period_start", period).limit(1000)))
      .reduce((n, r) => n + r.pages, 0);
  const lastMonth = monthStart(now, -1);
  const carry = sub && Date.parse(sub.created_at) < Date.parse(monthStart(now)) ? Math.max(0, plan - (await sum("usage_records", lastMonth))) : 0;
  const topups = await sum("page_topups", monthStart(now));
  return { plan, carry, topups, total: plan + carry + topups };
}

/** Pages this user may process this month (pageAllowance's total). */
export async function planPageLimit(client: () => SupabaseClient, userId: string): Promise<number> {
  return (await pageAllowance(client, userId)).total;
}

/** The stricter of the plan limit and the optional MONTHLY_PAGE_LIMIT env cap (null = no env cap). */
export const effectiveLimit = (plan: number, env: number | null) => (env === null ? plan : Math.min(plan, env));

/**
 * Cancels a live subscription at the end of its paid period (at once if nothing is paid yet: authenticated, or pending
 * with the renewal unpaid) and records cancel_at_period_end. Razorpay reports nothing about a scheduled cancel until the
 * period ends (checked in test mode: the entity is unchanged and retrieve_scheduled_changes is empty), so a cancel made
 * in the Razorpay Dashboard can't be shown. Every cancel goes through here: the app's button, the owner command
 * (scripts/cancel-subscription.mjs) and any admin panel. `call` is the Razorpay POST, passed in to keep this file
 * framework-neutral.
 */
export async function cancelSubscription(client: () => SupabaseClient, sub: SubscriptionRow, call: (path: string, body: unknown) => Promise<unknown>) {
  if (sub.cancel_at_period_end) return;
  if (sub.provider_plan_id !== MANUAL_PLAN_ID) await call(`/subscriptions/${encodeURIComponent(sub.provider_subscription_id)}/cancel`, { cancel_at_cycle_end: sub.status === "active" });
  const up = await client().from("subscriptions").update({ cancel_at_period_end: true }).eq("id", sub.id);
  if (up.error) throw toRepoError("cancel_subscription", up.error);
}

/** Before an account is deleted: makes sure Razorpay never charges it again. Throws if Razorpay or the database fails. */
export async function cancelAllSubscriptions(client: () => SupabaseClient, userId: string, call: (path: string, body: unknown) => Promise<unknown>) {
  const subs = await rows<SubscriptionRow>("cancel_all", client().from("subscriptions").select("*").eq("user_id", userId).in("status", [...SHOWN_STATUSES]));
  for (const sub of subs) await cancelSubscription(client, sub, call);
}

export type OrderEntity = { id?: string; amount?: number; amount_paid?: number; currency?: string; status?: string; notes?: Record<string, unknown> | unknown[] };
export type Entity = { id?: string; status?: string; plan_id?: string; customer_id?: string | null; current_start?: number | null; current_end?: number | null; paid_count?: number; notes?: Record<string, unknown> | unknown[] };
type EventBody = { event?: unknown; created_at?: unknown; payload?: { subscription?: { entity?: Entity }; order?: { entity?: OrderEntity }; payment?: { entity?: { id?: string; amount?: number } } } };
type Call = (path: string, body: unknown) => Promise<unknown>;
const iso = (s: number | null | undefined) => (typeof s === "number" && s > 0 ? new Date(s * 1000).toISOString() : undefined);
const AUDITED: Record<string, string> = { "subscription.activated": "subscription.activated", "subscription.cancelled": "subscription.cancelled" };

/** Refunds the unused part of a plan that an upgrade replaced. Never throws: the old plan is already closed, so a retry would not come back here. */
async function refundUnused(db: SupabaseClient, old: SubscriptionRow, now: number, call: Call) {
  try {
    const events = await rows<{ payload: EventBody }>("last_charge", db.from("billing_events").select("payload").eq("user_id", old.user_id)
      .eq("event_type", "subscription.charged").order("received_at", { ascending: false }).limit(50));
    const paid = events.find((e) => e.payload.payload?.subscription?.entity?.id === old.provider_subscription_id)?.payload.payload?.payment?.entity;
    const start = Date.parse(old.current_period_start ?? ""), end = Date.parse(old.current_period_end ?? "");
    if (!paid?.id || !paid.amount || !(end > start)) throw new Error("last charge not found");
    const amount = Math.floor(paid.amount * Math.min(1, Math.max(0, (end - now) / (end - start))));
    if (amount >= 100) await call(`/payments/${encodeURIComponent(paid.id)}/refund`, { amount }); // Razorpay's minimum is 1.00
  } catch (e) {
    console.error(`[billing] ${JSON.stringify({ event: "upgrade_refund_failed", subscription: old.id })}`);
    await alert("billing: upgrade paid, but the old plan's unused part was not refunded; refund it in Razorpay", e);
  }
}

/**
 * Handles one Razorpay webhook delivery and returns the HTTP status to answer with. 400: bad signature or body.
 * 200: applied, duplicate, stale, not ours, or a permanent problem (recorded on the billing_events row so it isn't retried
 * for 24 hours and disabled). A database failure throws: the route answers 503 and Razorpay retries; the event row stays
 * unprocessed, so the retry is applied rather than treated as a duplicate.
 */
export async function handleWebhook(client: () => SupabaseClient, raw: string, headers: Headers, secret: string | undefined, call: Call): Promise<{ status: number; result: string }> {
  if (!verifySignature(raw, headers.get("x-razorpay-signature"), secret)) return { status: 400, result: "bad_signature" };
  let body: EventBody;
  try {
    body = JSON.parse(raw);
  } catch {
    return { status: 400, result: "bad_json" };
  }
  const eventId = headers.get("x-razorpay-event-id");
  if (!eventId || typeof body.event !== "string" || !body.event) return { status: 400, result: "missing_event" };
  return applyEvent(client, eventId, body, call);
}

/**
 * Applies one event that is known to come from Razorpay: a signature-verified webhook, or what Razorpay's own API
 * answered (lib/payment-recheck.ts). Never pass anything a browser sent.
 */
export async function applyEvent(client: () => SupabaseClient, eventId: string, body: EventBody, call: Call): Promise<{ status: number; result: string }> {
  const event = String(body.event);
  const sub = body.payload?.subscription?.entity;
  const notes = sub?.notes && !Array.isArray(sub.notes) ? sub.notes : {};
  // A page top-up (one-time Razorpay Order created by /api/billing/topup); every other event is about a subscription.
  const order = event === "order.paid" ? body.payload?.order?.entity : undefined;
  const orderNotes = order?.notes && !Array.isArray(order.notes) ? order.notes : {};
  // The account is shared: never store or act on another project's events.
  if (order ? !order.id || orderNotes.app !== APP_TAG || orderNotes.kind !== "topup" : !sub?.id || notes.app !== APP_TAG) return { status: 200, result: "ignored" };

  const db = client();
  const ins = await db.from("billing_events").insert({ provider_event_id: eventId, event_type: event, payload: body });
  if (ins.error) {
    if (toRepoError("billing_event", ins.error).sqlState !== "23505") throw toRepoError("billing_event", ins.error);
    const [seen] = await rows<{ processed_at: string | null }>("billing_event", db.from("billing_events").select("processed_at").eq("provider", "razorpay").eq("provider_event_id", eventId).limit(1));
    if (seen?.processed_at) return { status: 200, result: "duplicate" };
  }
  const done = async (result: string, userId: string | null = null, error: string | null = null) => {
    const r = await db.from("billing_events").update({ processed_at: new Date().toISOString(), user_id: userId, error }).eq("provider", "razorpay").eq("provider_event_id", eventId);
    if (r.error) throw toRepoError("billing_event", r.error);
    return { status: 200, result };
  };

  if (order) {
    // The notes were written by our server when it created the order, and the event is signature-verified.
    const pages = Number(orderNotes.pages), userId = String(orderNotes.user_id ?? "");
    const at = typeof body.created_at === "number" ? new Date(body.created_at * 1000) : new Date();
    if (!Number.isInteger(pages) || pages < 1) return done("bad_topup", null, "bad_topup");
    const ins = await db.from("page_topups").insert({ user_id: userId, provider_order_id: order.id, pages, amount: (order.amount_paid ?? order.amount ?? 0) / 100,
      currency: order.currency ?? "", period_start: new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1)).toISOString().slice(0, 10) });
    const state = ins.error ? toRepoError("page_topup", ins.error).sqlState : null;
    if (state === "23505") return done("duplicate", userId); // already recorded under another event id
    if (state === "23503" || state === "22P02") return done("unknown_user", null, "unknown_user"); // account deleted, or not a user id
    if (ins.error) throw toRepoError("page_topup", ins.error);
    return done("applied", userId);
  }
  if (!sub?.id) return done("ignored"); // unreachable: the guard above required it; narrows the type
  const [row] = await rows<SubscriptionRow>("webhook_subscription", db.from("subscriptions").select("*").eq("provider_subscription_id", sub.id).limit(1));
  if (!row) return done("unknown_subscription", null, "unknown_subscription");

  const at = typeof body.created_at === "number" ? body.created_at * 1000 : NaN;
  if (!Number.isFinite(at)) return done("bad_created_at", row.user_id, "bad_created_at");
  // Out of order: an older event never overwrites a newer one. Same second is applied (activated + charged often share it).
  if (row.last_event_at && at < Date.parse(row.last_event_at)) return done("stale", row.user_id);

  // A repeat finds it already cancelled or refunded, which is fine; anything else throws so Razorpay retries.
  const once = (path: string, payload: unknown) => call(path, payload).catch((e) => {
    if (!/already|not cancellable/i.test((e as { description?: string }).description ?? "")) throw e;
  });
  // The subscription this one was bought to replace (written by our server in /api/billing/subscribe).
  const replaces = typeof notes.replaces === "string" ? notes.replaces : "";

  // Paid twice: a subscription that never ran here is being paid while another of theirs is live. Stop it and give the
  // money back. Before the age check, because the charge to refund can arrive after a newer event.
  const paymentId = event === "subscription.charged" ? body.payload?.payment?.entity?.id : undefined;
  if (!row.current_period_start && !isLive(row.status) && (paymentId || isLive(sub.status))) {
    const [other] = await rows<SubscriptionRow>("other_live", db.from("subscriptions").select("*").eq("user_id", row.user_id).neq("provider_plan_id", MANUAL_PLAN_ID).neq("provider_subscription_id", replaces).in("status", [...LIVE_STATUSES]).limit(1));
    if (other) {
      await once(`/subscriptions/${encodeURIComponent(sub.id)}/cancel`, { cancel_at_cycle_end: false });
      if (paymentId) await once(`/payments/${encodeURIComponent(paymentId)}/refund`, {});
      const up = await db.from("subscriptions").update({ status: "cancelled" }).eq("id", row.id);
      if (up.error) throw toRepoError("cancel_duplicate", up.error);
      console.error(`[billing] ${JSON.stringify({ event: "duplicate_subscription", subscription: row.id, refunded: !!paymentId })}`);
      await alert(paymentId ? "billing: paid twice, cancelled and refunded" : "billing: paid twice, cancelled");
      return done("duplicate_subscription", row.user_id, "duplicate_subscription");
    }
  }

  // A plan given by an admin, or the one this upgrade replaces, makes way for the paid one (only one may be live), but not before the payment went through.
  if (!isLive(row.status) && isLive(sub.status)) {
    const [live] = await rows<SubscriptionRow>("replaced_plan", db.from("subscriptions").select("*").eq("user_id", row.user_id).neq("id", row.id).in("status", [...LIVE_STATUSES]).limit(1));
    const given = live && (live.provider_plan_id === MANUAL_PLAN_ID || live.provider_subscription_id === replaces) ? live : undefined;
    // Left unprocessed on purpose: the activated or charged event does the switch.
    if (given && sub.status !== "active" && !paymentId) return { status: 200, result: "waiting" };
    if (given) {
      const bought = given.provider_plan_id !== MANUAL_PLAN_ID;
      if (bought) await once(`/subscriptions/${encodeURIComponent(given.provider_subscription_id)}/cancel`, { cancel_at_cycle_end: false });
      // Only the delivery that closes the old plan refunds it: activated and charged arrive together.
      const ended = await rows<{ id: string }>("end_replaced_plan", db.from("subscriptions").update({ status: "cancelled", current_period_end: new Date().toISOString() })
        .eq("id", given.id).in("status", [...LIVE_STATUSES]).select("id"));
      if (bought && ended.length) await refundUnused(db, given, at, call);
    }
  }

  const patch: Record<string, unknown> = { last_event_at: new Date(at).toISOString() };
  // "authenticated" can share a second with "activated"; it must never move a live subscription back.
  if (sub.status && STATUSES.has(sub.status) && !(sub.status === "authenticated" && row.status !== "created")) patch.status = sub.status;
  if (iso(sub.current_start)) patch.current_period_start = iso(sub.current_start);
  if (iso(sub.current_end)) patch.current_period_end = iso(sub.current_end);
  if (sub.customer_id) patch.provider_customer_id = sub.customer_id;
  let note: string | null = null;
  if (sub.plan_id && sub.plan_id !== row.provider_plan_id) {
    const p = priceKeyOf(sub.plan_id);
    if (p) Object.assign(patch, { plan: p.plan, provider_plan_id: sub.plan_id, monthly_page_limit: PLANS[p.plan].monthlyPages });
    else {
      note = "unknown_plan_id";
      await alert("billing: unknown Razorpay plan");
    }
  }
  // shortcut: read-then-write, so two deliveries for one subscription in the same instant could both pass the age check; add a conditional update if that is ever seen.
  const up = await db.from("subscriptions").update(patch).eq("id", row.id);
  if (up.error) {
    const err = toRepoError("apply_subscription", up.error);
    // A second live subscription for the user (they paid twice): keep the event, flag it for a manual refund.
    if (err.sqlState === "23505") {
      console.error(`[billing] ${JSON.stringify({ event: "second_live_subscription", subscription: row.id })}`);
      await alert("billing: two live subscriptions, check Razorpay");
      return done("conflict", row.user_id, "second_live_subscription");
    }
    throw err;
  }
  const action = AUDITED[event];
  if (action) {
    const a = await db.from("audit_logs").insert({ user_id: row.user_id, actor: "webhook", action, entity_type: "subscription", entity_id: row.id, metadata: { provider_subscription_id: sub.id, status: sub.status ?? null } });
    if (a.error) throw toRepoError("audit_log", a.error);
  }
  return done("applied", row.user_id, note);
}

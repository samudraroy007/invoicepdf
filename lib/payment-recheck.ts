// Finds payments whose Razorpay webhook never arrived and applies them through the webhook's own code (applyEvent).
// Run every 5 minutes by the scheduled dispatcher (netlify/dispatch.ts). Safe to repeat: every event id is fixed.
import type { SupabaseClient } from "@supabase/supabase-js";
import { alert } from "./alert.ts";
import { APP_TAG, applyEvent, LIVE_STATUSES, MANUAL_PLAN_ID, type Entity, type OrderEntity, type SubscriptionRow } from "./billing.ts";
import { toRepoError } from "./repo/errors.ts";

type Api = (method: "GET" | "POST", path: string, body?: unknown) => Promise<unknown>;
const MINUTE = 60_000, DAY = 24 * 60 * MINUTE;
/** Webhooks normally arrive in seconds. */
const WAIT_MS = 5 * MINUTE;
/** shortcut: a checkout paid more than 7 days after it was opened is not re-checked; widen this if that is ever seen. */
const SUBSCRIPTION_WINDOW_MS = 7 * DAY;
/** A renewal is normally collected and reported within hours; the plan stays on for 3 days meanwhile (lib/billing.ts). */
const RENEWAL_WAIT_MS = 60 * MINUTE;
/** Razorpay retries a webhook for 24 hours. */
const ORDER_WINDOW_MS = 3 * DAY;
const MAX_SUBSCRIPTIONS = 40, PARALLEL = 5, ORDER_PAGE = 100, MAX_ORDER_PAGES = 10;
/** Start no new Razorpay call after this long: a Netlify scheduled function is stopped at 30 seconds. */
const BUDGET_MS = 10_000;

const log = (event: string, f: Record<string, unknown> = {}) => console.info(`[recheck] ${JSON.stringify({ event, ...f })}`);

/** Returns how many paid subscriptions and top-ups it had to fix. */
export async function recheckPayments(client: () => SupabaseClient, api: Api, now = Date.now()): Promise<number> {
  const stopAt = Date.now() + BUDGET_MS;
  const post = (path: string, body?: unknown) => api(body === undefined ? "GET" : "POST", path, body);
  let fixed = 0;
  const attempt = async (what: string, fn: () => Promise<boolean>) => {
    try {
      if (!(await fn())) return;
      fixed++;
      log("fixed", { what });
      await alert(`billing: ${what} webhook was missing, fixed by the re-check`);
    } catch (e) {
      const status = (e as { status?: number } | null)?.status;
      log("failed", { what, error: status ?? (e as { code?: string } | null)?.code ?? (e as Error | null)?.name ?? "Error" });
      // 400 is Razorpay not knowing the id, such as a test-mode checkout after going live.
      if (status !== 400) await alert(`billing: ${what} re-check failed`, e);
    }
  };

  // "authenticated" too: the card was accepted but the event that starts the plan is missing.
  const { data, error } = await client().from("subscriptions").select("*").in("status", ["created", "authenticated"])
    .lt("created_at", new Date(now - WAIT_MS).toISOString()).gt("created_at", new Date(now - SUBSCRIPTION_WINDOW_MS).toISOString())
    .order("created_at", { ascending: false }).limit(1000);
  if (error) throw toRepoError("recheck_subscriptions", error);
  // Renewals: the period is over, but no event said that it was paid, failed or ended.
  const over = await client().from("subscriptions").select("*").in("status", ["authenticated", "active", "pending"]).neq("provider_plan_id", MANUAL_PLAN_ID)
    .lt("current_period_end", new Date(now - RENEWAL_WAIT_MS).toISOString()).order("current_period_end", { ascending: false }).limit(1000);
  if (over.error) throw toRepoError("recheck_renewals", over.error);
  const renewals = over.data as SubscriptionRow[];
  // Most are abandoned checkouts. The last hour's come first; the rest take turns at random, so none is always left out.
  const turn = (s: SubscriptionRow) => (now - Date.parse(s.created_at) < 60 * MINUTE || now - Date.parse(s.current_period_end ?? "") < DAY ? 0 : 1 + Math.random());
  const due = [...renewals, ...(data as SubscriptionRow[]).filter((s) => !renewals.some((r) => r.id === s.id))].map((s) => ({ s, t: turn(s) })).sort((a, b) => a.t - b.t).slice(0, MAX_SUBSCRIPTIONS).map((x) => x.s);

  await attempt("top-up", async () => (await recheckOrders(client, api, now, stopAt)) > 0);
  for (let i = 0; i < due.length && Date.now() < stopAt; i += PARALLEL)
    await Promise.all(due.slice(i, i + PARALLEL).map((s) => attempt("subscription", () => recheckSubscription(client, api, post, s))));
  return fixed;
}

async function recheckSubscription(client: () => SupabaseClient, api: Api, post: (path: string, body?: unknown) => Promise<unknown>, row: SubscriptionRow): Promise<boolean> {
  const id = encodeURIComponent(row.provider_subscription_id);
  // Taken before asking, so an event that happens after the answer is never treated as older than it.
  const created_at = Math.floor(Date.now() / 1000);
  const entity = (await api("GET", `/subscriptions/${id}`)) as Entity;
  const renewed = !!row.current_period_end && (entity.current_end ?? 0) * 1000 > Date.parse(row.current_period_end);
  if (!entity.status || (entity.status === row.status && !renewed)) return false;
  const period = row.current_period_end ? `:${Date.parse(row.current_period_end) / 1000}` : ""; // one id per renewal
  const apply = (event: string, payment?: { id: string }) =>
    applyEvent(client, `recheck:${row.provider_subscription_id}:${event}${period}`, { event, created_at, payload: { subscription: { entity }, ...(payment && { payment: { entity: payment } }) } }, post);

  let paid: string | undefined;
  if (entity.paid_count) {
    const { items } = (await api("GET", `/invoices?subscription_id=${id}`)) as { items?: { status?: string; payment_id?: string | null }[] };
    paid = items?.find((i) => i.status === "paid" && i.payment_id)?.payment_id ?? undefined;
  }
  // The charge first: if this is a second plan, that is the event that refunds it.
  let result = paid ? (await apply("subscription.charged", { id: paid })).result : "applied";
  if (result === "applied" || result === "duplicate") result = (await apply(`subscription.${entity.status === "active" ? "activated" : entity.status}`)).result;
  // An unpaid checkout that was closed or ran out is recorded too, but nobody lost anything.
  const matters = !!paid || (LIVE_STATUSES as readonly string[]).includes(entity.status);
  return matters && (result === "applied" || result === "duplicate_subscription");
}

/** Top-ups are not in our database until paid, so Razorpay's order list is the only record of a missed one. */
async function recheckOrders(client: () => SupabaseClient, api: Api, now: number, stopAt: number): Promise<number> {
  const paid: OrderEntity[] = [];
  const from = Math.floor((now - ORDER_WINDOW_MS) / 1000), to = Math.floor((now - WAIT_MS) / 1000);
  // Newest first. shortcut: 1000 orders of the shared account per run; older ones were seen by earlier runs.
  for (let page = 0; page < MAX_ORDER_PAGES && Date.now() < stopAt; page++) {
    const { items = [] } = (await api("GET", `/orders?from=${from}&to=${to}&count=${ORDER_PAGE}&skip=${page * ORDER_PAGE}`)) as { items?: OrderEntity[] };
    paid.push(...items.filter((o) => o.id && o.status === "paid" && o.notes && !Array.isArray(o.notes) && o.notes.app === APP_TAG && o.notes.kind === "topup"));
    if (items.length < ORDER_PAGE) break;
  }
  if (!paid.length) return 0;
  const { data, error } = await client().from("page_topups").select("provider_order_id").in("provider_order_id", paid.map((o) => o.id));
  if (error) throw toRepoError("recheck_topups", error);
  const have = new Set((data as { provider_order_id: string }[]).map((r) => r.provider_order_id));
  let fixed = 0;
  for (const entity of paid.filter((o) => !have.has(o.id!))) {
    // Dated now, not when it was paid: pages end with their month, and these could not be used until now.
    const { result } = await applyEvent(client, `recheck:${entity.id}`, { event: "order.paid", created_at: Math.floor(now / 1000), payload: { order: { entity } } }, (path, body) => api("POST", path, body));
    if (result === "applied") fixed++;
  }
  return fixed;
}

// Server-side Razorpay API calls (a few lines of fetch instead of the SDK). Keys are server-only env vars.
import "server-only";
import { findSubscription, LIVE_STATUSES, pageAllowance, SHOWN_STATUSES } from "./billing.ts";
import { defaultStore } from "./env.ts";
import { LOCAL_OWNER } from "./owner.ts";
import { FREE_MONTHLY_PAGES } from "./pricing.ts";
import { supabaseAdmin } from "./supabase/admin.ts";

const API = "https://api.razorpay.com/v1";

/** The service-role client the billing routes use. Mutable for tests only. */
export const billingDb = { client: supabaseAdmin };

/** The plan to show on the billing and settings pages, or null (no plan, or the local store has no billing). */
export async function shownSubscription(userId: string) {
  if (userId === LOCAL_OWNER || (process.env.DATA_STORE || defaultStore()) !== "supabase") return null;
  const live = await findSubscription(billingDb.client, userId, LIVE_STATUSES);
  if (live) return live;
  // A failed plan is shown only while it is the latest one: not after a newer plan was used and ended.
  const last = await findSubscription(billingDb.client, userId, [...SHOWN_STATUSES, "cancelled", "completed"]);
  return last && (SHOWN_STATUSES as readonly string[]).includes(last.status) ? last : null;
}

/** This month's pages: the plan's (or free) allowance, carried-over pages and top-ups. */
export async function pageLimit(userId: string) {
  if (userId === LOCAL_OWNER || (process.env.DATA_STORE || defaultStore()) !== "supabase") return { plan: FREE_MONTHLY_PAGES, carry: 0, topups: 0, total: FREE_MONTHLY_PAGES };
  return pageAllowance(billingDb.client, userId);
}

/** "Mar 5, 2027", in UTC like the rest of billing. */
export const billingDate = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString("en-US", { dateStyle: "medium", timeZone: "UTC" }) : null);

export const razorpayKeyId =() => process.env.RAZORPAY_KEY_ID?.trim() || undefined;

export class RazorpayError extends Error {
  readonly status: number;
  readonly description: string;
  constructor(status: number, description: string) {
    super(`Razorpay error ${status}`);
    this.status = status;
    this.description = description;
  }
}

/** One Razorpay API call. Throws RazorpayError with Razorpay's error description (never the keys). */
export async function razorpay<T = Record<string, unknown>>(method: "GET" | "POST" | "PATCH", path: string, body?: unknown): Promise<T> {
  const id = razorpayKeyId();
  const secret = process.env.RAZORPAY_KEY_SECRET?.trim();
  if (!id || !secret) throw new RazorpayError(0, "Razorpay keys are not set");
  const res = await fetch(API + path, {
    method,
    headers: { authorization: "Basic " + Buffer.from(`${id}:${secret}`).toString("base64"), ...(body !== undefined && { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new RazorpayError(res.status, String(json?.error?.description ?? ""));
  return json as T;
}

/** Billable pages recorded this UTC month (what the limit counts), or null on the local store. */
export async function recordedPagesThisMonth(userId: string): Promise<number | null> {
  if (userId === LOCAL_OWNER || (process.env.DATA_STORE || defaultStore()) !== "supabase") return null;
  const month = new Date().toISOString().slice(0, 7) + "-01";
  // shortcut: sums rows in JS and PostgREST returns at most 1000 rows; move to a SQL sum if anyone processes 1000+ documents a month.
  const { data, error } = await billingDb.client().from("usage_records").select("pages").eq("user_id", userId).eq("period_start", month).limit(1000);
  if (error) return null;
  return (data as { pages: number }[]).reduce((n, r) => n + r.pages, 0);
}

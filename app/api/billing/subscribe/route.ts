import { NextResponse } from "next/server";
import { APP_TAG, findSubscription, LIVE_STATUSES, providerPlanId, type Interval } from "@/lib/billing";
import { unauthorized } from "@/lib/owner";
import { PLAN_IDS, PLANS, type PlanId } from "@/lib/pricing";
import { billingDb, razorpay, razorpayKeyId } from "@/lib/razorpay";
import { resolveDisplayPricing } from "@/lib/region";
import { logRepoError, toRepoError } from "@/lib/repo/errors";
import { authConfigured } from "@/lib/supabase/config";
import { currentUser } from "@/lib/supabase/server";

const bad = (error: string, status = 400) => NextResponse.json({ error }, { status });
// Razorpay charges a subscription for at most 10 years.
const TOTAL_COUNT: Record<Interval, number> = { month: 120, year: 10 };

/**
 * POST { plan, interval, bank? } -> { subscriptionId, keyId } for Razorpay Checkout. Every other field is ignored: the country,
 * price and Razorpay plan are worked out here. Creating it grants nothing; only the verified webhook activates it.
 */
export async function POST(req: Request) {
  const user = authConfigured() ? await currentUser() : null; // no accounts = no billing
  if (!user) return unauthorized();
  const body = (await req.json().catch(() => null)) as { plan?: unknown; interval?: unknown; bank?: unknown } | null;
  const plan = body?.plan as PlanId;
  const interval = body?.interval as Interval;
  if (!PLAN_IDS.includes(plan) || (interval !== "month" && interval !== "year")) return bad("Choose a plan.");

  // Same server-side country resolution as the prices the user was shown.
  const price = resolveDisplayPricing(req.headers).pricing.prices[plan];
  const priced = body?.bank === true ? price.bank : price; // with the bank statements add-on
  const priceKey = interval === "year" ? priced.yearly.priceKey : priced.priceKey;
  const keyId = razorpayKeyId();
  const planId = providerPlanId(priceKey, keyId);
  if (!keyId || !planId) {
    console.error(`[billing] no Razorpay plan for ${priceKey}`);
    return bad("Payments aren't available right now. Try again later.", 503);
  }

  try {
    if (await findSubscription(billingDb.client, user.id, LIVE_STATUSES)) return bad("You already have a plan. Change or cancel it on this page.", 409);
    const sub = await razorpay<{ id: string }>("POST", "/subscriptions", {
      plan_id: planId, total_count: TOTAL_COUNT[interval], customer_notify: true,
      notes: { app: APP_TAG, user_id: user.id, plan, price_key: priceKey },
    });
    const ins = await billingDb.client().from("subscriptions").insert({
      user_id: user.id, plan, status: "created", provider_subscription_id: sub.id, provider_plan_id: planId, monthly_page_limit: PLANS[plan].monthlyPages,
    });
    if (ins.error) throw toRepoError("create_subscription", ins.error);
    return NextResponse.json({ subscriptionId: sub.id, keyId });
  } catch (e) {
    if (e instanceof Error && e.name !== "RepoError") console.error(`[billing] subscribe failed: ${e.message}`);
    else logRepoError(toRepoError("create_subscription", e));
    return bad("Couldn't start checkout. Try again shortly.", 503);
  }
}

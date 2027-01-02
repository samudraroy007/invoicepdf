import { NextResponse } from "next/server";
import { alert } from "@/lib/alert";
import { APP_TAG, findSubscription, isUpgrade, LIVE_STATUSES, MANUAL_PLAN_ID, mustReplace, priceKeyOf, providerPlanId, samePriceRegion, TOTAL_COUNT, type Interval } from "@/lib/billing";
import { unauthorized } from "@/lib/owner";
import { PLAN_IDS, PLANS, type PlanId } from "@/lib/pricing";
import { billingDb, razorpay, razorpayKeyId } from "@/lib/razorpay";
import { resolveDisplayPricing } from "@/lib/region";
import { logRepoError, toRepoError } from "@/lib/repo/errors";
import { authConfigured } from "@/lib/supabase/config";
import { currentUser } from "@/lib/supabase/server";

const bad = (error: string, status = 400) => NextResponse.json({ error }, { status });

/**
 * POST { plan, interval, bank? } -> { subscriptionId, keyId } for Razorpay Checkout. Every other field is ignored: the country,
 * price and Razorpay plan are worked out here. With a rupee plan, an upgrade opens checkout too: the new plan replaces it once paid. Creating it grants nothing; only the verified webhook activates it.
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
  let priceKey = interval === "year" ? priced.yearly.priceKey : priced.priceKey;
  const keyId = razorpayKeyId();

  try {
    // A plan given by an admin has no Razorpay subscription to change, so it is replaced by buying one; the webhook ends it.
    const [live, earlier] = await Promise.all([
      findSubscription(billingDb.client, user.id, LIVE_STATUSES),
      // An earlier checkout may be paid with its webhook still on the way, or still open in another tab.
      findSubscription(billingDb.client, user.id, ["created"]),
    ]);
    let replaces: string | undefined;
    if (live && live.provider_plan_id !== MANUAL_PLAN_ID) {
      const current = priceKeyOf(live.provider_plan_id);
      const bank = body?.bank === true || !!current?.bank; // an upgrade keeps the add-on
      if (!current || !mustReplace(current) || !isUpgrade(current, plan, bank) || live.status !== "active" || live.cancel_at_period_end)
        return bad("You already have a plan. Change or cancel it on this page.", 409);
      replaces = live.provider_subscription_id;
      priceKey = samePriceRegion(current, plan, bank, interval);
    }
    const planId = providerPlanId(priceKey, keyId);
    if (!keyId || !planId) {
      console.error(`[billing] no Razorpay plan for ${priceKey}`);
      return bad("Payments aren't available right now. Try again later.", 503);
    }
    let closing: Promise<unknown> | undefined;
    if (earlier) {
      const path = `/subscriptions/${encodeURIComponent(earlier.provider_subscription_id)}`;
      const { status, notes } = await razorpay<{ status: string; notes?: { replaces?: string } }>("GET", path);
      if ((LIVE_STATUSES as readonly string[]).includes(status)) return bad("You've already paid. Your plan is being activated: refresh in a minute.", 409);
      // The same plan again (the window was closed without paying): open that checkout again.
      if (status === "created" && earlier.provider_plan_id === planId && (!replaces || notes?.replaces === replaces)) return NextResponse.json({ subscriptionId: earlier.provider_subscription_id, keyId });
      // Close it, so it can't be paid as well. If this fails, the webhook still cancels and refunds a second payment.
      if (status === "created") closing = razorpay("POST", `${path}/cancel`, { cancel_at_cycle_end: false }).catch((e) => console.error(`[billing] old checkout not closed: ${(e as Error).message}`));
    }
    const [sub] = await Promise.all([razorpay<{ id: string }>("POST", "/subscriptions", {
      plan_id: planId, total_count: TOTAL_COUNT[interval], customer_notify: true,
      notes: { app: APP_TAG, user_id: user.id, plan, price_key: priceKey, ...(replaces && { replaces }) },
    }), closing]);
    const ins = await billingDb.client().from("subscriptions").insert({
      user_id: user.id, plan, status: "created", provider_subscription_id: sub.id, provider_plan_id: planId, monthly_page_limit: PLANS[plan].monthlyPages,
    });
    if (ins.error) throw toRepoError("create_subscription", ins.error);
    return NextResponse.json({ subscriptionId: sub.id, keyId });
  } catch (e) {
    if (e instanceof Error && e.name !== "RepoError") console.error(`[billing] subscribe failed: ${e.message}`);
    else logRepoError(toRepoError("create_subscription", e));
    await alert("billing: checkout failed", e);
    return bad("Couldn't start checkout. Try again shortly.", 503);
  }
}

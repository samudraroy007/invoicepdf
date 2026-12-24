import { NextResponse } from "next/server";
import { alert } from "@/lib/alert";
import { findSubscription, priceKeyOf, providerPlanId, TOTAL_COUNT, type Interval } from "@/lib/billing";
import { unauthorized } from "@/lib/owner";
import { PLAN_IDS, type PlanId } from "@/lib/pricing";
import { billingDb, razorpay, RazorpayError, razorpayKeyId } from "@/lib/razorpay";
import { authConfigured } from "@/lib/supabase/config";
import { currentUser } from "@/lib/supabase/server";

const bad = (error: string, status = 400) => NextResponse.json({ error }, { status });

/**
 * POST { plan, interval, bank? }: moves the user's plan, and adds or removes the bank statements add-on (bank omitted = unchanged). A bigger plan starts now (Razorpay charges the difference); a smaller
 * plan, or the same plan on another billing period, starts at the next renewal. The region and currency stay those of
 * the current subscription (Razorpay can't change a subscription's currency). Nothing is written here: the webhook
 * records the new plan once Razorpay applies it.
 */
export async function POST(req: Request) {
  const user = authConfigured() ? await currentUser() : null; // no accounts = no billing
  if (!user) return unauthorized();
  const body = (await req.json().catch(() => null)) as { plan?: unknown; interval?: unknown; bank?: unknown } | null;
  const plan = body?.plan as PlanId;
  const interval = body?.interval as Interval;
  if (!PLAN_IDS.includes(plan) || (interval !== "month" && interval !== "year")) return bad("Choose a plan.");

  try {
    // Razorpay updates only authenticated or active subscriptions.
    const sub = await findSubscription(billingDb.client, user.id, ["authenticated", "active"]);
    if (!sub) return bad("You don't have a plan that can be changed right now.", 409);
    if (sub.cancel_at_period_end) return bad("Your plan is set to cancel. Subscribe again after it ends to pick a new plan.", 409);
    const current = priceKeyOf(sub.provider_plan_id);
    if (!current) return bad("This plan can't be changed here. Contact support.", 409);
    const region = current.priceKey.slice(current.plan.length + 1, current.priceKey.lastIndexOf("-")).replace(/^bank-/, ""); // e.g. "in-inr"
    const bank = typeof body?.bank === "boolean" ? body.bank : current.bank; // not sent: the add-on stays as it is
    const priceKey = `${plan}${bank ? "-bank" : ""}-${region}-${interval}`;
    if (priceKey === current.priceKey) return bad("You're already on this plan.");
    const planId = providerPlanId(priceKey, razorpayKeyId());
    if (!planId) return bad("Payments aren't available right now. Try again later.", 503);

    // Costs more (bigger plan, or the add-on added to the same plan): now. Anything else: at renewal.
    const upgrade = PLAN_IDS.indexOf(plan) > PLAN_IDS.indexOf(current.plan) || (plan === current.plan && bank && !current.bank);
    await razorpay("PATCH", `/subscriptions/${encodeURIComponent(sub.provider_subscription_id)}`, {
      plan_id: planId, schedule_change_at: upgrade ? "now" : "cycle_end", customer_notify: true,
      // Charges left are counted in billing periods: 10 yearly ones must not become 10 months.
      ...(interval !== current.interval && { remaining_count: TOTAL_COUNT[interval] }),
    });
    return NextResponse.json({ scheduled: !upgrade });
  } catch (e) {
    // Razorpay doesn't allow plan changes on subscriptions paid by UPI Autopay or bank mandate.
    if (e instanceof RazorpayError && /upi|emandate|nach/i.test(e.description))
      return bad("Plans paid by UPI or bank mandate can't be changed. Cancel this plan, then choose the new one after it ends.", 409);
    console.error(`[billing] change failed: ${(e as Error).message}`);
    await alert("billing: plan change failed", e);
    return bad("Couldn't change your plan right now. Try again shortly.", 503);
  }
}

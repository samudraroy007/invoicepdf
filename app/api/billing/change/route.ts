import { NextResponse } from "next/server";
import { alert } from "@/lib/alert";
import { findSubscription, canSwitch, isUpgrade, priceKeyOf, providerPlanId, samePriceRegion, TOTAL_COUNT, type Interval } from "@/lib/billing";
import { unauthorized } from "@/lib/owner";
import { PLAN_IDS, type PlanId } from "@/lib/pricing";
import { billingDb, razorpay, razorpayKeyId } from "@/lib/razorpay";
import { authConfigured } from "@/lib/supabase/config";
import { currentUser } from "@/lib/supabase/server";

const bad = (error: string, status = 400) => NextResponse.json({ error }, { status });

/**
 * POST { plan, interval, bank? }: books a smaller plan, another billing period or dropping the bank statements add-on for
 * the next renewal (bank omitted = unchanged). Upgrades are bought through /api/billing/subscribe. The region and currency
 * stay those of the current subscription. Nothing is written here: the webhook records the new plan once Razorpay applies it.
 */
export async function POST(req: Request) {
  const user = authConfigured() ? await currentUser() : null; // no accounts = no billing
  if (!user) return unauthorized();
  const body = (await req.json().catch(() => null)) as { plan?: unknown; interval?: unknown; bank?: unknown } | null;
  const plan = body?.plan as PlanId;
  const interval = body?.interval as Interval;
  if (!PLAN_IDS.includes(plan) || (interval !== "month" && interval !== "year")) return bad("Choose a plan.");

  try {
    const sub = await findSubscription(billingDb.client, user.id, ["authenticated", "active"]);
    if (!sub) return bad("You don't have a plan that can be changed right now.", 409);
    if (sub.cancel_at_period_end) return bad("Your plan is set to cancel. Subscribe again after it ends to pick a new plan.", 409);
    const current = priceKeyOf(sub.provider_plan_id);
    if (!current) return bad("This plan can't be changed here. Contact support.", 409);
    const bank = typeof body?.bank === "boolean" ? body.bank : current.bank; // not sent: the add-on stays as it is
    const priceKey = samePriceRegion(current, plan, bank, interval);
    if (priceKey === current.priceKey) return bad("You're already on this plan.");
    if (isUpgrade(current, plan, bank)) return bad("Refresh the page, then upgrade from there.", 409);
    if (!canSwitch(current, sub.status)) return bad("This plan can't be switched. Cancel it, then choose the new one after it ends.", 409);
    const planId = providerPlanId(priceKey, razorpayKeyId());
    if (!planId) return bad("Payments aren't available right now. Try again later.", 503);

    await razorpay("PATCH", `/subscriptions/${encodeURIComponent(sub.provider_subscription_id)}`, {
      plan_id: planId, schedule_change_at: "cycle_end", customer_notify: true,
      // Charges left are counted in billing periods: 10 yearly ones must not become 10 months.
      ...(interval !== current.interval && { remaining_count: TOTAL_COUNT[interval] }),
    });
    return NextResponse.json({ ok: true });
  } catch (e) {
    console.error(`[billing] change failed: ${(e as Error).message}`);
    await alert("billing: plan change failed", e);
    return bad("Couldn't change your plan right now. Try again shortly.", 503);
  }
}

import { NextResponse } from "next/server";
import { findSubscription, LIVE_STATUSES } from "@/lib/billing";
import { unauthorized } from "@/lib/owner";
import { billingDb, razorpay } from "@/lib/razorpay";
import { toRepoError } from "@/lib/repo/errors";
import { authConfigured } from "@/lib/supabase/config";
import { currentUser } from "@/lib/supabase/server";

/**
 * POST: cancels the user's plan at the end of the current period, so they keep access until then. Razorpay sends
 * subscription.cancelled when it ends, and the webhook records that. Here we only note that it is set to cancel.
 */
export async function POST() {
  const user = authConfigured() ? await currentUser() : null; // no accounts = no billing
  if (!user) return unauthorized();
  try {
    const sub = await findSubscription(billingDb.client, user.id, LIVE_STATUSES);
    if (!sub) return NextResponse.json({ error: "You don't have a plan to cancel." }, { status: 404 });
    if (sub.cancel_at_period_end) return NextResponse.json({ ok: true });
    // Only an active plan has a paid period to finish; authenticated (never charged) or pending (renewal unpaid) ends now.
    await razorpay("POST", `/subscriptions/${encodeURIComponent(sub.provider_subscription_id)}/cancel`, { cancel_at_cycle_end: sub.status === "active" });
    const up = await billingDb.client().from("subscriptions").update({ cancel_at_period_end: true }).eq("id", sub.id);
    if (up.error) throw toRepoError("cancel_subscription", up.error);
    return NextResponse.json({ ok: true });
  } catch (e) {
    console.error(`[billing] cancel failed: ${(e as Error).message}`);
    return NextResponse.json({ error: "Couldn't cancel right now. Try again shortly." }, { status: 503 });
  }
}

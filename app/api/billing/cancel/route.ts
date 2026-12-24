import { NextResponse } from "next/server";
import { alert } from "@/lib/alert";
import { cancelSubscription, findSubscription, LIVE_STATUSES } from "@/lib/billing";
import { unauthorized } from "@/lib/owner";
import { billingDb, razorpay } from "@/lib/razorpay";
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
    await cancelSubscription(billingDb.client, sub, (path, body) => razorpay("POST", path, body));
    return NextResponse.json({ ok: true });
  } catch (e) {
    console.error(`[billing] cancel failed: ${(e as Error).message}`);
    await alert("billing: cancel failed", e);
    return NextResponse.json({ error: "Couldn't cancel right now. Try again shortly." }, { status: 503 });
  }
}

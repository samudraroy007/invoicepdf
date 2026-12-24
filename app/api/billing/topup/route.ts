import { NextResponse } from "next/server";
import { alert } from "@/lib/alert";
import { APP_TAG, entitledSubscription } from "@/lib/billing";
import { unauthorized } from "@/lib/owner";
import { TOPUP_PAGES } from "@/lib/pricing";
import { billingDb, razorpay, razorpayKeyId } from "@/lib/razorpay";
import { resolveDisplayPricing } from "@/lib/region";
import { authConfigured } from "@/lib/supabase/config";
import { currentUser } from "@/lib/supabase/server";

const bad = (error: string, status = 400) => NextResponse.json({ error }, { status });

/**
 * POST { packs: 1–10 } -> { orderId, keyId } for Razorpay Checkout: a one-time payment for packs × TOPUP_PAGES pages,
 * usable until the end of this UTC month. Paid plans only. The price comes from the same server-side region as the
 * prices shown; nothing else the browser sends is used. Paying grants nothing here: the order.paid webhook does.
 */
export async function POST(req: Request) {
  const user = authConfigured() ? await currentUser() : null; // no accounts = no billing
  if (!user) return unauthorized();
  const packs = (await req.json().catch(() => null))?.packs;
  if (!Number.isInteger(packs) || packs < 1 || packs > 10) return bad("Choose 1 to 10 packs.");
  const keyId = razorpayKeyId();
  if (!keyId) return bad("Payments aren't available right now. Try again later.", 503);
  try {
    if (!(await entitledSubscription(billingDb.client, user.id))) return bad("Top-ups are for paid plans. Choose a plan first.", 409);
    const { pricing } = resolveDisplayPricing(req.headers);
    const order = await razorpay<{ id: string }>("POST", "/orders", {
      amount: Math.round(pricing.topUp.amount * packs * 100), currency: pricing.currency, receipt: `topup-${Date.now()}`,
      notes: { app: APP_TAG, kind: "topup", user_id: user.id, pages: packs * TOPUP_PAGES },
    });
    return NextResponse.json({ orderId: order.id, keyId });
  } catch (e) {
    console.error(`[billing] top-up order failed: ${(e as Error).message}`);
    await alert("billing: top-up failed", e);
    return bad("Couldn't start checkout. Try again shortly.", 503);
  }
}

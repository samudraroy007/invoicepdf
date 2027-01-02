import { NextResponse } from "next/server";
import { alert } from "@/lib/alert";
import { APP_TAG, entitledSubscription, planPricing } from "@/lib/billing";
import { unauthorized } from "@/lib/owner";
import { TOPUP_PAGES } from "@/lib/pricing";
import { billingDb, razorpay, razorpayKeyId } from "@/lib/razorpay";
import { resolveDisplayPricing } from "@/lib/region";
import { authConfigured } from "@/lib/supabase/config";
import { currentUser } from "@/lib/supabase/server";

const bad = (error: string, status = 400) => NextResponse.json({ error }, { status });

/**
 * POST { packs: 1–10 } -> { orderId, keyId } for Razorpay Checkout: a one-time payment for packs × TOPUP_PAGES pages,
 * usable this UTC month; unused ones carry over one month. Paid plans only. The price comes from the region the plan was bought
 * in (a plan given by an admin: the visitor's), as on the page; nothing else the browser sends is used. Paying grants nothing here: the order.paid webhook does.
 */
export async function POST(req: Request) {
  const user = authConfigured() ? await currentUser() : null; // no accounts = no billing
  if (!user) return unauthorized();
  const body = (await req.json().catch(() => null)) as { packs?: unknown; shown?: unknown } | null;
  const packs = body?.packs as number;
  if (!Number.isInteger(packs) || packs < 1 || packs > 10) return bad("Choose 1 to 10 packs.");
  const keyId = razorpayKeyId();
  if (!keyId) return bad("Payments aren't available right now. Try again later.", 503);
  try {
    const sub = await entitledSubscription(billingDb.client, user.id);
    if (!sub) return bad("Top-ups are for paid plans. Choose a plan first.", 409);
    const pricing = planPricing(sub) ?? resolveDisplayPricing(req.headers).pricing;
    const amount = Math.round(pricing.topUp.amount * packs * 100);
    if (body?.shown !== undefined && body.shown !== `${amount} ${pricing.currency}`) return bad("The price changed while this page was open. Refresh it, then try again.", 409);
    const order = await razorpay<{ id: string }>("POST", "/orders", {
      amount, currency: pricing.currency, receipt: `topup-${Date.now()}`,
      notes: { app: APP_TAG, kind: "topup", user_id: user.id, pages: packs * TOPUP_PAGES },
    });
    return NextResponse.json({ orderId: order.id, keyId });
  } catch (e) {
    console.error(`[billing] top-up order failed: ${(e as Error).message}`);
    await alert("billing: top-up failed", e);
    return bad("Couldn't start checkout. Try again shortly.", 503);
  }
}

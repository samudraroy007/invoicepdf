import { NextResponse } from "next/server";
import { alert } from "@/lib/alert";
import { APP_TAG, findSubscription, LIVE_STATUSES, MANUAL_PLAN_ID, providerPlanId, RENEWING_S, TOTAL_COUNT, upgradeOffer, type Interval } from "@/lib/billing";
import { unauthorized } from "@/lib/owner";
import { PLAN_IDS, PLANS, type PlanId } from "@/lib/pricing";
import { billingDb, razorpay, razorpayKeyId } from "@/lib/razorpay";
import { resolveDisplayPricing } from "@/lib/region";
import { logRepoError, toRepoError } from "@/lib/repo/errors";
import { authConfigured } from "@/lib/supabase/config";
import { currentUser } from "@/lib/supabase/server";

type Made = { id: string; created_at: string };

const bad = (error: string, status = 400) => NextResponse.json({ error }, { status });

/**
 * POST { plan, interval, bank?, shown } -> { subscriptionId, keyId } for Razorpay Checkout. `shown` is the price the page
 * showed and is only compared, so nobody is asked to pay another amount. Every other field is ignored: the country,
 * price and Razorpay plan are worked out here. Creating it grants nothing; only the
 * verified webhook activates it. An upgrade opens checkout too: only the difference is paid now (upgradeOffer).
 */
export async function POST(req: Request) {
  const user = authConfigured() ? await currentUser() : null; // no accounts = no billing
  if (!user) return unauthorized();
  const body = (await req.json().catch(() => null)) as { plan?: unknown; interval?: unknown; bank?: unknown; shown?: unknown } | null;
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
    const paidPlan = live && live.provider_plan_id !== MANUAL_PLAN_ID ? live : null;
    const offer = paidPlan && upgradeOffer(paidPlan, plan, body?.bank === true);
    if (paidPlan && (!offer || offer.interval !== interval)) return bad("You already have a plan. Change or cancel it on this page.", 409);
    // The page was open overnight (an upgrade costs less each day), or the visitor's country changed since.
    if (offer ? body?.shown !== offer.amount : body?.shown !== undefined && body.shown !== price.priceKey)
      return bad("The price changed while this page was open. It's up to date now: check it, then click again.", 409);
    if (offer) priceKey = offer.priceKey;
    const planId = providerPlanId(priceKey, keyId);
    if (!keyId || !planId) {
      console.error(`[billing] no Razorpay plan for ${priceKey}`);
      return bad("Payments aren't available right now. Try again later.", 503);
    }
    const now = Math.floor(Date.now() / 1000);
    const create = () => razorpay<{ id: string }>("POST", "/subscriptions", {
      plan_id: planId, total_count: TOTAL_COUNT[interval], customer_notify: true,
      notes: { app: APP_TAG, user_id: user.id, plan, price_key: priceKey, ...(offer && { upgrade_of: paidPlan.provider_subscription_id }) },
      // Payable for a day at most: the difference gets smaller, and it must be paid before the old plan's renewal is collected.
      ...(offer && { start_at: offer.startAt, expire_by: Math.min(now + 86_400, offer.startAt - RENEWING_S + 3600),
        addons: [{ item: { name: `Upgrade to ${PLANS[plan].name}: difference until your renewal`, amount: offer.amount, currency: offer.currency } }] }),
    });
    const cancel = (id: string) => razorpay("POST", `/subscriptions/${encodeURIComponent(id)}/cancel`, { cancel_at_cycle_end: false }).catch((e) => console.error(`[billing] old checkout not closed: ${(e as Error).message}`));
    // An upgrade never opens an earlier checkout again (its amount may be old), so it is made while that one is looked up.
    const making = offer ? create() : undefined;
    making?.catch(() => {}); // reported where it is awaited
    let closing: Promise<unknown> | undefined;
    if (earlier) {
      const { status } = await razorpay<{ status: string }>("GET", `/subscriptions/${encodeURIComponent(earlier.provider_subscription_id)}`);
      if ((LIVE_STATUSES as readonly string[]).includes(status)) {
        if (making) await making.then((s) => cancel(s.id), () => {});
        return bad("You've already paid. Your plan is being activated: refresh in a minute.", 409);
      }
      // The same plan again (the window was closed without paying): open that checkout again.
      if (!offer && status === "created" && earlier.provider_plan_id === planId) return NextResponse.json({ subscriptionId: earlier.provider_subscription_id, keyId });
      // Close it, so it can't be paid as well. If this fails, the webhook still cancels and refunds a second payment.
      if (status === "created") closing = cancel(earlier.provider_subscription_id);
    }
    const [sub] = await Promise.all([making ?? create(), closing]);
    const ins = await billingDb.client().from("subscriptions").insert({
      user_id: user.id, plan, status: "created", provider_subscription_id: sub.id, provider_plan_id: planId, monthly_page_limit: PLANS[plan].monthlyPages,
    }).select("id, created_at");
    if (ins.error) throw toRepoError("create_subscription", ins.error);
    // Clicked twice, or in two tabs, at the same moment: each request made a checkout. Only the newest stays payable, so
    // nobody can pay two. Every request saves its own first, so at least the later of any two sees the other.
    const [mine] = ins.data as Made[];
    const open = await billingDb.client().from("subscriptions").select("id, created_at, provider_subscription_id").eq("user_id", user.id).eq("status", "created")
      .gt("created_at", new Date(Date.now() - 10 * 60_000).toISOString());
    if (open.error) throw toRepoError("open_checkouts", open.error);
    const others = (open.data as (Made & { provider_subscription_id: string })[]).filter((o) => o.id !== mine.id && o.id !== earlier?.id);
    if (others.some((o) => o.created_at > mine.created_at || (o.created_at === mine.created_at && o.id > mine.id))) {
      await cancel(sub.id);
      return bad("The payment window is already open in another tab. Continue there.", 409);
    }
    await Promise.all(others.map(async (o) => {
      const { status } = await razorpay<{ status: string }>("GET", `/subscriptions/${encodeURIComponent(o.provider_subscription_id)}`);
      if (status === "created") await cancel(o.provider_subscription_id); // never one that was just paid
    }));
    return NextResponse.json({ subscriptionId: sub.id, keyId });
  } catch (e) {
    if (e instanceof Error && e.name !== "RepoError") console.error(`[billing] subscribe failed: ${e.message}`);
    else logRepoError(toRepoError("create_subscription", e));
    await alert("billing: checkout failed", e);
    return bad("Couldn't start checkout. Try again shortly.", 503);
  }
}

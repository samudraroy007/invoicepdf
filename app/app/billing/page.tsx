import type { Metadata } from "next";
import Link from "next/link";
import { Suspense, type ReactNode } from "react";
import { Landmark, CreditCard, Gauge, Receipt, Settings2 } from "lucide-react";
import { CancelButton, PlanButton, RemoveBankButton, TopUpButton } from "@/components/BillingActions";
import { CancelAnytime, PlanCards, RegionNote, pages } from "@/components/Pricing";
import { PageHeader } from "@/components/ui";
import { repo } from "@/lib/repo";
import { pageWorkspace } from "@/lib/owner";
import { canSwitch, LIVE_STATUSES, MANUAL_PLAN_ID, periodEndDate, planPricing, priceKeyOf, upgradeOffer } from "@/lib/billing";
import { pageLimit, razorpay, recordedPagesThisMonth, shownSubscription } from "@/lib/razorpay";
import { getDisplayPricing } from "@/lib/display-pricing";
import { FEATURES, FREE_MONTHLY_PAGES, PERKS, PLANS, planChange, type PlanId } from "@/lib/pricing";
import { pagesThisMonth } from "@/lib/usage";

export const metadata: Metadata = { title: "Plan and billing" };

const ACTION_LABEL = { choose: "Choose", upgrade: "Upgrade to", downgrade: "Downgrade to", current: "Current plan:" } as const;

function Card({ icon: Icon, title, children, aside }: { icon: typeof CreditCard; title: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <section className="card p-5 md:p-6" aria-label={title}>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <h2 className="flex items-center gap-2 font-semibold"><Icon className="size-4 text-muted" aria-hidden /> {title}</h2>
        {aside && <div className="ml-auto">{aside}</div>}
      </div>
      {children}
    </section>
  );
}

const STATUS_LABEL: Record<string, string> = {
  authenticated: "Activating", active: "Active", pending: "Payment retrying", halted: "Payment failed", paused: "Paused",
};

/** A switch booked for the next renewal. Only Razorpay knows it, so it is streamed in, and left out if Razorpay doesn't answer. */
async function Booked({ id, on }: { id: string; on: string }) {
  const path = `/subscriptions/${encodeURIComponent(id)}`;
  const next = await razorpay<{ has_scheduled_changes?: boolean }>("GET", path)
    .then((s) => (s.has_scheduled_changes ? razorpay<{ plan_id?: string }>("GET", `${path}/retrieve_scheduled_changes`) : null)).catch(() => null);
  const to = next?.plan_id ? priceKeyOf(next.plan_id) : null;
  return to && <p role="status" className="mt-3 text-sm">Changes to {PLANS[to.plan].name} ({to.interval === "year" ? "yearly" : "monthly"}{to.bank && ", with bank statements"}) on {on}.</p>;
}

export default async function BillingPage() {
  const display = await getDisplayPricing();
  const ws = await pageWorkspace();
  // A plan of their own keeps running, and charging, while they work in the team: it must stay visible and cancellable.
  const mine = ws.member ? await shownSubscription(ws.userId) : null;
  if (ws.member) return (
    <div className="space-y-6">
      <PageHeader title="Plan and billing" description="Your team's plan." />
      <Card icon={CreditCard} title="Team plan">
        <p className="text-sm text-muted">You&apos;re a member of a {ws.plan ? PLANS[ws.plan].name : ""} team. Your team owner manages the plan and billing, and your uploads use the team&apos;s monthly pages.</p>
      </Card>
      {mine && mine.provider_plan_id !== MANUAL_PLAN_ID && (LIVE_STATUSES as readonly string[]).includes(mine.status) && (
        <Card icon={Settings2} title="Your own plan">
          <p className="text-sm text-muted">You also have your own {PLANS[mine.plan].name} plan. {mine.cancel_at_period_end ? `It is cancelled and ends on ${periodEndDate(mine) ?? "the end of the period"}. You won't be charged again.` : "You are still charged for it, and you don't need it while you're in this team. It works again if you leave the team."}</p>
          {!mine.cancel_at_period_end && <div className="mt-4"><CancelButton until={periodEndDate(mine)} endsNow={mine.status === "pending"} /></div>}
        </Card>
      )}
    </div>
  );
  const owner = ws.ownerId;
  const [sub, allowance, recorded] = await Promise.all([shownSubscription(owner), pageLimit(owner), recordedPagesThisMonth(owner)]);
  const current: PlanId | null = sub?.plan ?? null;
  const priced = sub ? priceKeyOf(sub.provider_plan_id) : null;
  const interval = sub ? priced?.interval ?? "month" : null;
  const bank = !!priced?.bank;
  const limit = allowance.total;
  const canSubscribe = !sub || sub.status === "halted" || sub.status === "paused";
  // A paid plan keeps the prices of the region it was bought in, so that is what its owner sees, also when abroad.
  const own = sub && !canSubscribe ? planPricing(sub) : null;
  const pricing = own ?? display.pricing;
  const label = own ? `Prices in your plan's currency (${own.currency})` : display.label;
  // Paid a moment ago: the event that starts the plan is still on its way.
  const activating = sub?.status === "authenticated" && !sub.current_period_end;
  const canChange = sub && (sub.status === "active" || sub.status === "authenticated") && !activating && !sub.cancel_at_period_end;
  const manual = sub?.provider_plan_id === MANUAL_PLAN_ID;
  const bankOffer = sub && !bank ? upgradeOffer(sub, sub.plan, true) : null;
  const renews = periodEndDate(sub);
  const renewalDue = !!sub?.current_period_end && !manual && !sub.cancel_at_period_end && !canSubscribe && sub.status !== "pending" && Date.parse(sub.current_period_end) < new Date().getTime();
  // Shown when there is no offer although the plan is running: its renewal is being collected (upgradeOffer).
  const renewing = `Your plan renews ${renews && !renewalDue ? `on ${renews}` : "soon"}. You can upgrade right after that.`;
  const switchable = canChange && priced && canSwitch(priced, sub.status);
  const switchLater = (to: string) => `To ${to}, cancel your plan and choose again when it ends${renews && !renewalDue ? ` on ${renews}` : ""}. You keep everything until then.`;
  /** What a dearer plan leaves out (API has no folders or accounting exports), so nobody loses it by surprise. */
  const lost = (from: PlanId, to: PlanId) => [
    ...FEATURES.filter((f) => f.plans.includes(from) && !f.plans.includes(to)).map((f) => f.label),
    ...(PERKS[to].retentionDays < PERKS[from].retentionDays ? [`Documents kept ${PERKS[from].retentionDays} days (${PERKS[to].retentionDays} on ${PLANS[to].name})`] : []),
  ];
  const used = recorded ?? pagesThisMonth(await repo.listDocuments(owner));
  const pct = Math.min(100, Math.round((used / limit) * 100));
  const month = new Date().toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });

  return (
    <div className="space-y-6">
      <PageHeader title="Plan and billing" description="Your plan, monthly usage and billing." />

      <div className="grid gap-6 lg:grid-cols-2">
        <Card icon={CreditCard} title="Current plan" aside={sub && <span className="rounded-full bg-side px-2.5 py-0.5 text-xs font-medium text-muted">{sub.status === "authenticated" && renews ? "Active" : STATUS_LABEL[sub.status] ?? sub.status}</span>}>
          <div className="text-2xl font-semibold tracking-tight">{current ? PLANS[current].name : "Free"}</div>
          <p className="mt-1 text-sm text-muted">
            {current ? `${pages(sub!.monthly_page_limit)} per month` : `${pages(FREE_MONTHLY_PAGES)} per month. Choose a plan below for more.`}
          </p>
          {sub && (
            <dl className="mt-4 grid grid-cols-2 gap-3 text-sm">
              <div><dt className="text-muted">Billing period</dt><dd className="font-medium">{manual ? "Free, given by support" : interval === "year" ? "Yearly" : "Monthly"}</dd></div>
              <div>
                <dt className="text-muted">{manual ? "Ends on" : canSubscribe ? "Ended on" : sub.cancel_at_period_end ? "Cancels on" : "Renews on"}</dt>
                <dd className="font-medium">{renewalDue ? "Payment in progress" : sub.status === "pending" ? "Once the payment goes through" : renews ?? "After your first payment"}</dd>
              </div>
            </dl>
          )}
          {switchable && renews && <Suspense><Booked id={sub.provider_subscription_id} on={renews} /></Suspense>}
          {sub?.status === "pending" && <p className="mt-3 text-sm text-orange">Your last payment failed. Razorpay is retrying it; your plan stays on meanwhile.</p>}
          {sub?.status === "halted" && <p className="mt-3 text-sm text-red">Payments failed, so your plan is paused at the free allowance. Choose a plan below to subscribe again.</p>}
        </Card>

        <Card icon={Gauge} title="Usage this month" aside={<span className="text-xs text-muted">{month}</span>}>
          <div className="font-mono text-2xl tracking-tight">{pages(used)} <span className="font-sans text-base tracking-normal text-muted">of {pages(limit)}</span></div>
          <p className="mt-1 text-sm text-muted">
            Pages processed this month (UTC).{allowance.carry > 0 && ` Includes ${pages(allowance.carry)} carried over from last month.`}
            {allowance.topups > 0 && ` Includes ${pages(allowance.topups)} of top-ups.`} Uploads over the limit are refused until next month, a top-up or an upgrade.
          </p>
          <div className="mt-4 h-2 overflow-hidden rounded-full bg-side" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label="Monthly page limit used">
            <div className={`h-full rounded-full ${pct >= 100 ? "bg-red" : pct >= 80 ? "bg-orange" : "bg-chart"}`} style={{ width: `${pct}%` }} />
          </div>
          {sub && !canSubscribe && (
            <div className="mt-4 border-t border-line pt-4">
              <p className="mb-2 text-sm text-muted">Need more this month? Unused plan and top-up pages carry over one month.</p>
              <TopUpButton amount={pricing.topUp.amount} currency={pricing.currency} />
            </div>
          )}
        </Card>
      </div>

      <section className="space-y-4" aria-labelledby="change-plan">
        <div className="flex flex-wrap items-end gap-3">
          <h2 id="change-plan" className="text-lg font-semibold">{current ? "Change plan" : "Choose a plan"}</h2>
          <Link href="/pricing" className="ml-auto text-sm text-accent hover:underline">Compare plans</Link>
        </div>
        <RegionNote label={label} />
        <CancelAnytime />
        {manual && <p className="text-center text-sm text-muted">Your current plan is free. It ends as soon as you pay for a new one.</p>}
        {sub && !canSubscribe && !manual && !canChange && (
          <p className="text-center text-sm text-muted">{activating ? "Your plan is being activated. You can change it in a few minutes." : sub.cancel_at_period_end ? `Your plan is cancelled. You can choose a new one when it ends${renews ? ` on ${renews}` : ""}.` : "You can change your plan once your last payment goes through."}</p>
        )}
        {(canSubscribe || manual) && (
          <label className="mx-auto flex w-fit items-center gap-2 rounded-xl border border-line bg-panel px-4 py-2 text-sm">
            <input type="checkbox" name="bank-addon" className="accent-accent" />
            <span><span className="font-medium">Add bank statements to Excel</span> <span className="text-muted">+{pricing.bankAddOn.label}/month on any plan</span></span>
          </label>
        )}
        <PlanCards
          pricing={pricing}
          yearly={interval === "year"}
          action={(id) => {
            const change = planChange(canSubscribe ? null : current, id);
            const primary = change === "upgrade" || (change === "choose" && id === "pro");
            if (change === "current" && canChange && priced) {
              // Same card, other billing period: the Monthly | Yearly toggle (CSS only) decides which button shows.
              const own = <button type="button" disabled className="btn w-full justify-center">Current plan</button>;
              const to = interval === "year" ? "monthly" : "yearly";
              const other = !switchable ? <p className="text-center text-sm text-muted">{switchLater(`switch to ${to} billing`)}</p> : <PlanButton plan={id} label={`Switch to ${to}`} primary={false} change shown={pricing.prices[id].priceKey} />;
              return (
                <>
                  <div className="group-has-[[value=yearly]:checked]:hidden">{interval === "year" ? other : own}</div>
                  <div className="hidden group-has-[[value=yearly]:checked]:block">{interval === "year" ? own : other}</div>
                </>
              );
            }
            if (change === "current" || (!canSubscribe && !canChange && !manual))
              return <button type="button" disabled className="btn w-full justify-center">{change === "current" ? "Current plan" : `${ACTION_LABEL[change]} ${PLANS[id].name}`}</button>;
            const offer = sub && !canSubscribe ? upgradeOffer(sub, id) : null;
            const gone = change === "upgrade" && current ? lost(current, id) : [];
            const warning = gone.length > 0 && (
              <div className="mb-4 rounded-lg bg-orange-soft px-3 py-2 text-xs text-orange">
                <p className="font-medium">{PLANS[id].name} does not include these parts of your {PLANS[current!].name} plan:</p>
                <ul className="mt-1 list-disc pl-4">{gone.map((g) => <li key={g}>{g}</li>)}</ul>
              </div>
            );
            if (offer) {
              // Same card, other billing period: an upgrade keeps the one you have.
              const buy = (
                <>
                  {warning}
                  <p className="text-center font-semibold tabular-nums">Only {offer.label} more today</p>
                  <p className="mt-1 mb-3 text-center text-xs text-pretty text-muted">{PLANS[id].name} starts right away. From {renews} you pay {offer.nextLabel} every {offer.interval}{bank && ", bank statements included"}.</p>
                  <PlanButton plan={id} label={`Upgrade to ${PLANS[id].name}`} primary={primary} change={false} interval={offer.interval} shown={offer.amount} />
                </>
              );
              const other = <button type="button" disabled className="btn w-full justify-center">Your plan is billed {offer.interval === "year" ? "yearly" : "monthly"}</button>;
              return (
                <>
                  <div className="group-has-[[value=yearly]:checked]:hidden">{offer.interval === "year" ? other : buy}</div>
                  <div className="hidden group-has-[[value=yearly]:checked]:block">{offer.interval === "year" ? buy : other}</div>
                </>
              );
            }
            if (canChange && !manual && change === "upgrade") return <p className="text-center text-sm text-muted">{renewing}</p>;
            if (canChange && !manual && !switchable) return <p className="text-center text-sm text-muted">{switchLater(`move to ${PLANS[id].name}`)}</p>;
            return <>{warning}<PlanButton plan={id} label={`${ACTION_LABEL[change]} ${PLANS[id].name}`} primary={primary} change={!canSubscribe && !manual} shown={pricing.prices[id].priceKey} /></>;
          }}
        />
      </section>

      {sub && !canSubscribe && !manual && (
        <Card icon={Landmark} title="Bank statements add-on" aside={<span className="rounded-full bg-side px-2.5 py-0.5 text-xs font-medium text-muted">{bank ? "On" : "Off"}</span>}>
          <p className="mb-4 text-sm text-muted">Turn bank statement PDFs into Excel, with every running balance checked. Statement pages use your monthly pages.</p>
          {bankOffer ? (
            <>
              <p className="mb-3 text-sm">Only <span className="font-semibold tabular-nums">{bankOffer.label}</span> more today. It starts right away, and from {renews} your plan with the add-on is {bankOffer.nextLabel} every {bankOffer.interval}.</p>
              <PlanButton plan={current!} label="Add bank statements" primary change={false} interval={bankOffer.interval} bank shown={bankOffer.amount} />
            </>
          )
            : canChange && !bank ? <p className="text-sm text-muted">{renewing}</p>
            : switchable ? <RemoveBankButton plan={current!} interval={interval ?? "month"} />
            : canChange ? <p className="text-sm text-muted">{switchLater("remove the add-on")}</p>
            : <p className="text-sm text-muted">The add-on can be changed while your plan is active.</p>}
        </Card>
      )}

      <div className="grid gap-6 lg:grid-cols-2">
        <Card icon={Receipt} title="Receipts">
          <p className="text-sm text-muted">Razorpay emails you a receipt after every payment.</p>
        </Card>
        <Card icon={Settings2} title="Manage subscription">
          {activating ? (
            <p className="text-sm text-muted">Your plan is being activated. Refresh this page in a few minutes to manage it.</p>
          ) : sub && !canSubscribe && !sub.cancel_at_period_end ? (
            <>
              <p className="mb-4 text-sm text-muted">{sub.status === "pending" ? "Your last payment failed, so cancelling ends your plan right away. You won't be charged again." : `Cancel anytime in one click. You keep your plan until ${renews && !renewalDue ? renews : "the end of the period"} and you won't be charged again.`}</p>
              <CancelButton until={renewalDue ? null : renews} endsNow={sub.status === "pending"} />
            </>
          ) : (
            <p className="text-sm text-muted">{sub?.cancel_at_period_end ? `Your plan is cancelled and ends on ${renews ?? "the end of the period"}. You won't be charged again.` : "You have no paid plan to manage."}</p>
          )}
        </Card>
      </div>
    </div>
  );
}

import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { Landmark, CreditCard, Gauge, Receipt, Settings2 } from "lucide-react";
import { BankAddOnButton, CancelButton, PlanButton, TopUpButton } from "@/components/BillingActions";
import { CancelAnytime, PlanCards, RegionNote, pages } from "@/components/Pricing";
import { PageHeader } from "@/components/ui";
import { repo } from "@/lib/repo";
import { pageWorkspace } from "@/lib/owner";
import { MANUAL_PLAN_ID, mustReplace, priceKeyOf } from "@/lib/billing";
import { billingDate, pageLimit, recordedPagesThisMonth, shownSubscription } from "@/lib/razorpay";
import { getDisplayPricing } from "@/lib/display-pricing";
import { FREE_MONTHLY_PAGES, PLANS, planChange, type PlanId } from "@/lib/pricing";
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

export default async function BillingPage() {
  const { pricing, label } = await getDisplayPricing();
  const ws = await pageWorkspace();
  if (ws.member) return (
    <div className="space-y-6">
      <PageHeader title="Plan and billing" description="Your team's plan." />
      <Card icon={CreditCard} title="Team plan">
        <p className="text-sm text-muted">You&apos;re a member of a {ws.plan ? PLANS[ws.plan].name : ""} team. Your team owner manages the plan and billing, and your uploads use the team&apos;s monthly pages.</p>
      </Card>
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
  const canChange = sub && (sub.status === "active" || sub.status === "authenticated") && !sub.cancel_at_period_end;
  const manual = sub?.provider_plan_id === MANUAL_PLAN_ID;
  const replaces = canChange && priced && mustReplace(priced) ? PLANS[priced.plan].name : undefined; // upgrades go through checkout
  const renews = billingDate(sub?.current_period_end ?? null);
  const used = recorded ?? pagesThisMonth(await repo.listDocuments(owner));
  const pct = Math.min(100, Math.round((used / limit) * 100));
  const month = new Date().toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });

  return (
    <div className="space-y-6">
      <PageHeader title="Plan and billing" description="Your plan, monthly usage and billing." />

      <div className="grid gap-6 lg:grid-cols-2">
        <Card icon={CreditCard} title="Current plan" aside={sub && <span className="rounded-full bg-side px-2.5 py-0.5 text-xs font-medium text-muted">{STATUS_LABEL[sub.status] ?? sub.status}</span>}>
          <div className="text-2xl font-semibold tracking-tight">{current ? PLANS[current].name : "Free"}</div>
          <p className="mt-1 text-sm text-muted">
            {current ? `${pages(sub!.monthly_page_limit)} per month` : `${pages(FREE_MONTHLY_PAGES)} per month. Choose a plan below for more.`}
          </p>
          {sub && (
            <dl className="mt-4 grid grid-cols-2 gap-3 text-sm">
              <div><dt className="text-muted">Billing period</dt><dd className="font-medium">{manual ? "Free, given by support" : interval === "year" ? "Yearly" : "Monthly"}</dd></div>
              <div>
                <dt className="text-muted">{manual ? "Ends on" : sub.cancel_at_period_end ? "Cancels on" : "Renews on"}</dt>
                <dd className="font-medium">{renews ?? "After your first payment"}</dd>
              </div>
            </dl>
          )}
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
              <p className="mb-2 text-sm text-muted">Need more this month? Top-ups last until the month ends. Unused plan pages carry over one month.</p>
              <TopUpButton price={pricing.topUp.label} />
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
        {(canSubscribe || manual) && (
          <label className="mx-auto flex w-fit items-center gap-2 rounded-xl border border-line bg-panel px-4 py-2 text-sm">
            <input type="checkbox" name="bank-addon" className="accent-accent" />
            <span><span className="font-medium">Add bank statements to Excel</span> <span className="text-muted">+{pricing.bankAddOn.label}/month on any plan</span></span>
          </label>
        )}
        <PlanCards
          pricing={pricing}
          action={(id) => {
            const change = planChange(canSubscribe ? null : current, id);
            const primary = change === "upgrade" || (change === "choose" && id === "pro");
            if (change === "current" && canChange && priced) {
              // Same card, other billing period: the Monthly | Yearly toggle (CSS only) decides which button shows.
              const own = <button type="button" disabled className="btn w-full justify-center">Current plan</button>;
              const other = <PlanButton plan={id} label={`Switch to ${interval === "year" ? "monthly" : "yearly"}`} primary={false} change />;
              return (
                <>
                  <div className="group-has-[[value=yearly]:checked]:hidden">{interval === "year" ? other : own}</div>
                  <div className="hidden group-has-[[value=yearly]:checked]:block">{interval === "year" ? own : other}</div>
                </>
              );
            }
            if (change === "current" || (!canSubscribe && !canChange && !manual))
              return <button type="button" disabled className="btn w-full justify-center">{change === "current" ? "Current plan" : `${ACTION_LABEL[change]} ${PLANS[id].name}`}</button>;
            return <PlanButton plan={id} label={`${ACTION_LABEL[change]} ${PLANS[id].name}`} primary={primary} change={!canSubscribe && !manual && !(replaces && change === "upgrade")} replaces={change === "upgrade" ? replaces : undefined} />;
          }}
        />
      </section>

      {sub && !canSubscribe && !manual && (
        <Card icon={Landmark} title="Bank statements add-on" aside={<span className="rounded-full bg-side px-2.5 py-0.5 text-xs font-medium text-muted">{bank ? "On" : "Off"}</span>}>
          <p className="mb-4 text-sm text-muted">Turn bank statement PDFs into Excel, with every running balance checked. Statement pages use your monthly pages.</p>
          {replaces && !bank ? <PlanButton plan={current!} label={`Add for ${pricing.bankAddOn.label}/month`} primary change={false} replaces={replaces} interval={interval ?? "month"} bank />
            : canChange ? <BankAddOnButton plan={current!} interval={interval ?? "month"} on={bank} price={`${pricing.bankAddOn.label}`} />
            : <p className="text-sm text-muted">The add-on can be changed while your plan is active.</p>}
        </Card>
      )}

      <div className="grid gap-6 lg:grid-cols-2">
        <Card icon={Receipt} title="Receipts">
          <p className="text-sm text-muted">Razorpay emails you a receipt after every payment.</p>
        </Card>
        <Card icon={Settings2} title="Manage subscription">
          {sub && !canSubscribe && !sub.cancel_at_period_end ? (
            <>
              <p className="mb-4 text-sm text-muted">Cancel anytime in one click. You keep your plan until {renews ?? "the end of the period"} and you won&apos;t be charged again.</p>
              <CancelButton until={renews} />
            </>
          ) : (
            <p className="text-sm text-muted">{sub?.cancel_at_period_end ? `Your plan is cancelled and ends on ${renews ?? "the end of the period"}. You won't be charged again.` : "You have no paid plan to manage."}</p>
          )}
        </Card>
      </div>
    </div>
  );
}

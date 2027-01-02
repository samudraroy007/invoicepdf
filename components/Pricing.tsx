import Link from "next/link";
import type { ReactNode } from "react";
import { Check, MapPin } from "lucide-react";
import {
  BILLING_INTERVAL, FEATURES, PERKS, YEARLY_MONTHS_CHARGED, PLAN_IDS, PLANS, RECOMMENDED_PLAN, type PlanId, type RegionalPricing,
} from "@/lib/pricing";

const users = (n: number) => (n === Infinity ? "Unlimited users" : `${n} user${n === 1 ? "" : "s"}`);
const kept = (days: number) => (days % 365 === 0 ? `${days / 365} year${days === 365 ? "" : "s"}` : `${days} days`);

export const pages = (n: number) => `${n.toLocaleString("en-US")} ${n === 1 ? "page" : "pages"}`;

/** Shown next to every set of plan cards. */
export function CancelAnytime() {
  return <p className="text-center text-sm font-medium">Cancel anytime in one click. Plans renew automatically until you cancel. <Link href="/refund" className="underline">Payments are non-refundable</Link>.</p>;
}

/** Subtle, read-only note saying which region's prices are shown. There is intentionally no way to change it. */
export function RegionNote({ label }: { label: string }) {
  return (
    <p className="text-center text-xs text-pretty text-muted">
      <MapPin className="mr-1 inline size-3.5 align-[-3px]" aria-hidden />
      {label}
    </p>
  );
}

// CSS-only toggle (radio + :has) so PlanCards stays a server component and `action` can stay a render prop.
const showYearly = "hidden group-has-[[value=yearly]:checked]:inline";
const showMonthly = "group-has-[[value=yearly]:checked]:hidden";
const toggleOption = "cursor-pointer rounded-full px-4 py-1.5 text-sm font-medium text-muted transition has-[:checked]:bg-ink has-[:checked]:text-panel has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-accent has-[:focus-visible]:ring-offset-2";

/** The three plan cards with a Monthly | Yearly toggle that only changes the prices. `action` renders each card's button; marketing pages default to sign-up. */
export function PlanCards({ pricing, action, yearly = false }: { pricing: RegionalPricing; yearly?: boolean; action?: (plan: PlanId) => ReactNode }) {
  return (
    <div className="group space-y-6">
    <fieldset className="mx-auto flex w-fit gap-1 rounded-full border border-line bg-panel p-1">
      <legend className="sr-only">Billing period</legend>
      <label className={toggleOption}><input type="radio" name="billing-period" value="monthly" defaultChecked={!yearly} className="sr-only" />Monthly</label>
      <label className={toggleOption}><input type="radio" name="billing-period" value="yearly" defaultChecked={yearly} className="sr-only" />Yearly <span>· {12 - YEARLY_MONTHS_CHARGED} months free</span></label>
    </fieldset>
    <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
      {PLAN_IDS.map((id) => {
        const plan = PLANS[id];
        const featured = id === RECOMMENDED_PLAN;
        const price = pricing.prices[id];
        return (
          <div key={id} className={`card relative flex flex-col p-6 ${featured ? "border-accent ring-1 ring-accent" : ""}`}>
            {featured && <span className="absolute -top-3 left-6 rounded-full bg-accent px-2.5 py-0.5 text-xs font-medium text-panel">Recommended</span>}
            <h3 className="font-semibold">{plan.name}</h3>
            <p className="mt-1 text-sm text-muted">{plan.blurb}</p>
            <p className="mt-5 flex flex-wrap items-baseline">
              <s className={`${showYearly} basis-full text-xl font-medium text-muted tabular-nums`}><span className="sr-only">Was </span>{price.label}</s>
              <span className="text-4xl font-semibold tracking-tight tabular-nums">
                <span className={showMonthly}>{price.label}</span><span className={showYearly}>{price.yearly.perMonthLabel}</span>
              </span>
              <span className="text-sm text-muted">/{BILLING_INTERVAL}</span>
              <span className="hidden basis-full text-xs text-muted group-has-[[value=yearly]:checked]:block">Billed annually ({price.yearly.label}/year)</span>
            </p>
            <p className="mt-3 rounded-lg bg-side px-3 py-2 text-sm">
              <span className="font-medium">{pages(plan.monthlyPages)}</span> per month
              <span className="block text-xs text-muted">That&apos;s <span className={showMonthly}>{price.perPage}</span><span className={showYearly}>{price.yearly.perPage}</span> per page</span>
            </p>
            <ul className="mt-5 flex-1 space-y-2.5 text-sm">
              <li className="flex gap-2.5 font-medium"><Check className="mt-0.5 size-4 shrink-0 text-accent" aria-hidden />{users(PERKS[id].users)}</li>
              <li className="flex gap-2.5 font-medium"><Check className="mt-0.5 size-4 shrink-0 text-accent" aria-hidden />Documents kept {kept(PERKS[id].retentionDays)}</li>
              {FEATURES.filter((f) => f.plans.includes(id)).map((f) => (
                <li key={f.label} className="flex gap-2.5"><Check className="mt-0.5 size-4 shrink-0 text-accent" aria-hidden />{f.label}</li>
              ))}
            </ul>
            <div className="mt-8">
              {action ? action(id) : <Link href="/signup" className={`w-full justify-center ${featured ? "btn-primary" : "btn"}`}>Get started with {plan.name}</Link>}
              <p className="mt-2 text-center text-xs text-muted">
                Renews automatically at <span className={showMonthly}>{price.label} every month</span><span className={showYearly}>{price.yearly.label} every year</span> until you cancel.
                {action && <> With bank statements: <span className={showMonthly}>{price.bank.label} every month</span><span className={showYearly}>{price.bank.yearly.label} every year</span>.</>} Cancel anytime in one click. No refunds.
              </p>
            </div>
          </div>
        );
      })}
    </div>
    </div>
  );
}

export function ComparisonTable({ pricing }: { pricing: RegionalPricing }) {
  return (
    <div className="card overflow-x-auto">
      <table className="w-full min-w-[560px] text-sm">
        <caption className="sr-only">Plan comparison</caption>
        <thead>
          <tr className="border-b border-line text-left">
            <th scope="col" className="px-4 py-3 font-medium text-muted">Compare plans</th>
            {PLAN_IDS.map((id) => (
              <th key={id} scope="col" className={`px-4 py-3 text-center font-semibold ${id === RECOMMENDED_PLAN ? "text-accent" : ""}`}>{PLANS[id].name}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          <tr className="border-b border-line">
            <th scope="row" className="px-4 py-3 text-left font-medium">Monthly price</th>
            {PLAN_IDS.map((id) => <td key={id} className="px-4 py-3 text-center tabular-nums">{pricing.prices[id].label}</td>)}
          </tr>
          <tr className="border-b border-line">
            <th scope="row" className="px-4 py-3 text-left font-medium">Pages per month</th>
            {PLAN_IDS.map((id) => <td key={id} className="px-4 py-3 text-center tabular-nums">{PLANS[id].monthlyPages.toLocaleString("en-US")}</td>)}
          </tr>
          <tr className="border-b border-line">
            <th scope="row" className="px-4 py-3 text-left font-medium">Price per page</th>
            {PLAN_IDS.map((id) => <td key={id} className="px-4 py-3 text-center tabular-nums">{pricing.prices[id].perPage}</td>)}
          </tr>
          <tr className="border-b border-line">
            <th scope="row" className="px-4 py-3 text-left font-medium">Users</th>
            {PLAN_IDS.map((id) => <td key={id} className="px-4 py-3 text-center tabular-nums">{PERKS[id].users === Infinity ? "Unlimited" : PERKS[id].users}</td>)}
          </tr>
          <tr className="border-b border-line">
            <th scope="row" className="px-4 py-3 text-left font-medium">Documents kept for</th>
            {PLAN_IDS.map((id) => <td key={id} className="px-4 py-3 text-center">{kept(PERKS[id].retentionDays)}</td>)}
          </tr>
          {FEATURES.map((f) => (
            <tr key={f.label} className="border-b border-line last:border-0">
              <th scope="row" className="px-4 py-3 text-left font-normal">{f.label}</th>
              {PLAN_IDS.map((id) => (
                <td key={id} className="px-4 py-3 text-center">
                  {f.plans.includes(id) ? <Check className="mx-auto size-4 text-accent" aria-label="Included" /> : <span className="text-muted" aria-label="Not included">—</span>}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

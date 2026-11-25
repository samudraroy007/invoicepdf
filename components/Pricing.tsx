import Link from "next/link";
import type { ReactNode } from "react";
import { Check, Info, MapPin } from "lucide-react";
import {
  BILLING_INTERVAL, FEATURES, PLAN_IDS, PLANS, RECOMMENDED_PLAN, type PlanId, type RegionalPricing,
} from "@/lib/pricing";

export const pages = (n: number) => `${n.toLocaleString("en-US")} ${n === 1 ? "page" : "pages"}`;

/** Plain statement that nothing here can be bought yet. */
export function BillingNotice({ children }: { children?: ReactNode }) {
  return (
    <p className="flex items-start gap-2 rounded-lg border border-orange/30 bg-orange-soft/60 px-3 py-2 text-sm text-orange">
      <Info className="mt-0.5 size-4 shrink-0" aria-hidden />
      <span>{children ?? "Billing is not yet available. Prices and page limits are proposed and may change before launch. No payment is taken."}</span>
    </p>
  );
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

/** The three plan cards. `action` renders each card's button; marketing pages default to sign-up. */
export function PlanCards({ pricing, action }: { pricing: RegionalPricing; action?: (plan: PlanId) => ReactNode }) {
  return (
    <div className="grid gap-4 lg:grid-cols-3">
      {PLAN_IDS.map((id) => {
        const plan = PLANS[id];
        const featured = id === RECOMMENDED_PLAN;
        const price = pricing.prices[id];
        return (
          <div key={id} className={`card relative flex flex-col p-6 ${featured ? "border-violet ring-1 ring-violet" : ""}`}>
            {featured && <span className="absolute -top-3 left-6 rounded-full bg-violet px-2.5 py-0.5 text-xs font-medium text-white">Recommended</span>}
            <h3 className="font-semibold">{plan.name}</h3>
            <p className="mt-1 text-sm text-muted">{plan.blurb}</p>
            <p className="mt-5">
              <span className="text-4xl font-semibold tracking-tight tabular-nums">{price.label}</span>
              <span className="text-sm text-muted">/{BILLING_INTERVAL}</span>
            </p>
            <p className="mt-3 rounded-lg bg-side px-3 py-2 text-sm">
              <span className="font-medium">{pages(plan.monthlyPages)}</span> per month <span className="text-xs text-muted">(proposed)</span>
            </p>
            <ul className="mt-5 flex-1 space-y-2.5 text-sm">
              {FEATURES.filter((f) => f.plans.includes(id)).map((f) => (
                <li key={f.label} className="flex gap-2.5"><Check className="mt-0.5 size-4 shrink-0 text-violet" aria-hidden />{f.label}</li>
              ))}
            </ul>
            <div className="mt-8">
              {action ? action(id) : <Link href="/signup" className={`w-full justify-center ${featured ? "btn-primary" : "btn"}`}>Get started with {plan.name}</Link>}
            </div>
          </div>
        );
      })}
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
              <th key={id} scope="col" className={`px-4 py-3 text-center font-semibold ${id === RECOMMENDED_PLAN ? "text-violet" : ""}`}>{PLANS[id].name}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          <tr className="border-b border-line">
            <th scope="row" className="px-4 py-3 text-left font-medium">Monthly price</th>
            {PLAN_IDS.map((id) => <td key={id} className="px-4 py-3 text-center tabular-nums">{pricing.prices[id].label}</td>)}
          </tr>
          <tr className="border-b border-line">
            <th scope="row" className="px-4 py-3 text-left font-medium">Pages per month <span className="font-normal text-muted">(proposed)</span></th>
            {PLAN_IDS.map((id) => <td key={id} className="px-4 py-3 text-center tabular-nums">{PLANS[id].monthlyPages.toLocaleString("en-US")}</td>)}
          </tr>
          {FEATURES.map((f) => (
            <tr key={f.label} className="border-b border-line last:border-0">
              <th scope="row" className="px-4 py-3 text-left font-normal">{f.label}</th>
              {PLAN_IDS.map((id) => (
                <td key={id} className="px-4 py-3 text-center">
                  {f.plans.includes(id) ? <Check className="mx-auto size-4 text-violet" aria-label="Included" /> : <span className="text-muted" aria-label="Not included">—</span>}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

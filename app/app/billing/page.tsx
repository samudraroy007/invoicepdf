import type { Metadata } from "next";
import { headers } from "next/headers";
import Link from "next/link";
import type { ReactNode } from "react";
import { CreditCard, Gauge, Receipt, Settings2 } from "lucide-react";
import { BillingNotice, PlanCards, RegionPicker, pages } from "@/components/Pricing";
import { PageHeader } from "@/components/ui";
import { listDocuments } from "@/lib/db";
import { MOCK_SUBSCRIPTION } from "@/lib/placeholders";
import { PLAN_IDS, PLANS, planChange, regionalPricing, type PlanId } from "@/lib/pricing";
import { detectCountry } from "@/lib/region";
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

export default async function BillingPage({ searchParams }: PageProps<"/app/billing">) {
  const sp = await searchParams;
  const { country, source } = detectCountry(await headers(), typeof sp.country === "string" ? sp.country : null);
  const pricing = regionalPricing(country);
  const current: PlanId | null = MOCK_SUBSCRIPTION.planId;
  const used = pagesThisMonth(listDocuments());
  const month = new Date().toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });

  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <PageHeader title="Plan and billing" description="Your plan, monthly usage and billing history." />
      <BillingNotice>Billing is not yet available. You can&apos;t subscribe, change plan or pay yet, and nothing is charged. Prices and page limits are proposed.</BillingNotice>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card icon={CreditCard} title="Current plan" aside={<span className="rounded-full bg-side px-2.5 py-0.5 text-xs font-medium text-muted">Billing not available</span>}>
          <div className="text-2xl font-semibold tracking-tight">{current ? PLANS[current].name : "No plan"}</div>
          <p className="mt-1 text-sm text-muted">
            {current
              ? `${pricing.prices[current].label}/month · ${pages(PLANS[current].monthlyPages)} per month`
              : "You're using the preview. Plans can be chosen once billing launches."}
          </p>
          <dl className="mt-4 grid grid-cols-2 gap-3 text-sm">
            <div><dt className="text-muted">Status</dt><dd className="font-medium">Not subscribed</dd></div>
            <div><dt className="text-muted">Billing period</dt><dd className="font-medium">Monthly (when available)</dd></div>
          </dl>
        </Card>

        <Card icon={Gauge} title="Usage this month" aside={<span className="text-xs text-muted">{month}</span>}>
          <div className="text-2xl font-semibold tracking-tight tabular-nums">{pages(used)}</div>
          <p className="mt-1 text-sm text-muted">Pages in documents uploaded this month. {current ? "" : "No monthly limit applies during the preview."}</p>
          <ul className="mt-4 space-y-3 text-sm" aria-label="Usage against each plan's proposed monthly limit">
            {PLAN_IDS.map((id) => {
              const limit = PLANS[id].monthlyPages;
              const pct = Math.min(100, Math.round((used / limit) * 100));
              return (
                <li key={id}>
                  <div className="mb-1 flex justify-between"><span>{PLANS[id].name} <span className="text-muted">({pages(limit)}, proposed)</span></span><span className="tabular-nums text-muted">{pct}%</span></div>
                  <div className="h-2 overflow-hidden rounded-full bg-side" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label={`${PLANS[id].name} limit used`}>
                    <div className={`h-full rounded-full ${pct >= 100 ? "bg-red" : pct >= 80 ? "bg-orange" : "bg-violet"}`} style={{ width: `${pct}%` }} />
                  </div>
                </li>
              );
            })}
          </ul>
        </Card>
      </div>

      <section className="space-y-4" aria-labelledby="change-plan">
        <div className="flex flex-wrap items-end gap-3">
          <h2 id="change-plan" className="text-lg font-semibold">Change plan</h2>
          <Link href="/pricing" className="ml-auto text-sm text-violet hover:underline">Compare plans</Link>
        </div>
        <RegionPicker pricing={pricing} source={source} action="/app/billing" />
        <PlanCards
          pricing={pricing}
          action={(id) => {
            const change = planChange(current, id);
            return (
              <>
                <button type="button" disabled className={`w-full justify-center ${change === "upgrade" || (change === "choose" && id === "pro") ? "btn-primary" : "btn"}`}>
                  {ACTION_LABEL[change]} {PLANS[id].name}
                </button>
                <p className="mt-2 text-center text-xs text-muted">Billing is not yet available</p>
              </>
            );
          }}
        />
      </section>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card icon={Receipt} title="Billing history">
          <div className="rounded-lg border border-dashed border-line p-6 text-center text-sm text-muted">
            No invoices yet. Billing is not yet available, so there is no billing history.
          </div>
        </Card>
        <Card icon={Settings2} title="Manage subscription">
          <p className="text-sm text-muted">Payment method, billing details, receipts and cancellation will be managed here once billing is available.</p>
          <button type="button" className="btn mt-4" disabled>Manage subscription</button>
          <p className="mt-2 text-xs text-muted">Billing is not yet available.</p>
        </Card>
      </div>
    </div>
  );
}

import type { Metadata } from "next";
import { ChevronDown } from "lucide-react";
import { CancelAnytime, ComparisonTable, PlanCards, RegionNote, pages } from "@/components/Pricing";
import { BRAND } from "@/lib/brand";
import { getDisplayPricing } from "@/lib/display-pricing";
import { FREE_MONTHLY_PAGES, LOCAL_PRICES, PLAN_IDS, PLANS, TOPUP_PAGES, YEARLY_MONTHS_CHARGED, countryName } from "@/lib/pricing";

export const metadata: Metadata = { title: "Pricing", description: `${BRAND.name} plans and regional pricing, billed monthly or yearly.` };

const localCountries = Object.keys(LOCAL_PRICES).map(countryName).join(" and ");
const limits = PLAN_IDS.map((id) => `${PLANS[id].name} ${pages(PLANS[id].monthlyPages)}`).join(", ");

const FAQ = [
  { q: "Can I subscribe now?", a: "Yes. Create an account, then choose a plan on the Plan and billing page. Payments are handled by Razorpay." },
  { q: "How does billing work?", a: `Plans are billed monthly, or yearly for the price of ${YEARLY_MONTHS_CHARGED} months (${12 - YEARLY_MONTHS_CHARGED} months free), and renew automatically. Cancel anytime in one click on the Plan and billing page: you keep your plan until the end of the period you paid for and are not charged again.` },
  { q: "What counts towards my monthly limit?", a: `Pages, not files: a three-page invoice uses three pages. Proposed monthly allowances are ${limits}. These limits are early estimates and may change before launch.` },
  { q: "What happens if I reach my limit?", a: `Buy a top-up of ${TOPUP_PAGES} pages, usable until the month ends, or upgrade. Unused plan pages carry over to the next month. Without a paid plan you can process ${FREE_MONTHLY_PAGES} pages a month for free.` },
  { q: "Why do prices differ by country?", a: "We price by region so the product is affordable for accounting teams in lower-cost markets. The plans and features are the same everywhere; only the price differs." },
  { q: "How is my region chosen?", a: "Automatically, from the approximate location of your internet connection. If that isn't available, we estimate it from your browser's region setting, and otherwise show standard international pricing. The same region decides the price at checkout." },
  { q: "Can I choose a different country?", a: "No. Regional prices are based on where you are, not on a country you pick. If the region shown looks wrong, contact us before you subscribe." },
  { q: "Which currencies are shown?", a: `Prices are shown in local currency for ${localCountries}, and in US dollars everywhere else. You are charged in the currency shown.` },

];

export default async function PricingPage() {
  const { pricing, label } = await getDisplayPricing();

  return (
    <div className="mx-auto max-w-6xl space-y-16 px-4 py-16 sm:px-6 lg:py-20">
      <section className="space-y-8">
        <div className="mx-auto max-w-2xl text-center">
          <p className="text-sm font-medium text-violet">Pricing</p>
          <h1 className="mt-2 text-4xl font-semibold tracking-tight text-balance sm:text-5xl">Simple plans, priced for your region</h1>
          <p className="mt-4 text-base leading-relaxed text-muted text-pretty">Every plan reads, checks and exports your invoices, with unlimited team members. Bigger plans add client folders, saved templates, accounting-software exports, longer storage and the API.</p>
        </div>
        <div className="mx-auto max-w-3xl"><CancelAnytime /></div>
        <div className="space-y-3">
          <RegionNote label={label} />
          <PlanCards pricing={pricing} />
        </div>
      </section>

      <section aria-labelledby="compare" className="space-y-6">
        <h2 id="compare" className="text-center text-2xl font-semibold tracking-tight">Compare plans</h2>
        <ComparisonTable pricing={pricing} />
      </section>

      <section aria-labelledby="pricing-faq" className="mx-auto max-w-3xl space-y-6">
        <h2 id="pricing-faq" className="text-center text-2xl font-semibold tracking-tight">Billing and pricing questions</h2>
        <div className="divide-y divide-line rounded-xl border border-line bg-panel">
          {FAQ.map((f) => (
            <details key={f.q} className="group px-5">
              <summary className="flex cursor-pointer list-none items-center gap-4 py-4 font-medium [&::-webkit-details-marker]:hidden">
                {f.q}
                <ChevronDown className="ml-auto size-4 shrink-0 text-muted transition group-open:rotate-180" aria-hidden />
              </summary>
              <p className="pb-5 text-sm leading-relaxed text-muted">{f.a}</p>
            </details>
          ))}
        </div>
      </section>
    </div>
  );
}

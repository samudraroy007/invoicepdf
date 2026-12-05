// Single source of truth for plans, regional prices and limits. Components read from here; never hard-code a price.
//
// Display: pages get prices via getDisplayPricing() (lib/display-pricing.ts), which resolves the country server-side
// from request headers. Visitors cannot choose a country.
//
// Future checkout (not built): the client may only say which plan it wants, validated against PLAN_IDS. The server must
// resolve and verify the billing country itself (IP alone is not proof), call regionalPricing() with that country, and
// map the resulting `priceKey` to the payment provider's plan ID from a server-side table. Never accept a country, tier,
// price, priceKey or provider plan ID sent by the browser. Nothing here depends on a payment provider.

export const PLAN_IDS = ["starter", "pro", "business"] as const;
export type PlanId = (typeof PLAN_IDS)[number];
export type Tier = 1 | 2 | 3 | 4;
export type Currency = "USD" | "INR" | "GBP";

export const BILLING_INTERVAL = "month" as const;
/** Yearly plans charge this many months up front: "2 months free". Shown as a toggle on the same three cards. */
export const YEARLY_MONTHS_CHARGED = 10;
export const RECOMMENDED_PLAN: PlanId = "pro";

/** Proposed monthly page allowances: initial hypotheses, not final commercial commitments. */
export const LIMITS_ARE_PROPOSED = true;

export const PLANS: Record<PlanId, { name: string; blurb: string; monthlyPages: number }> = {
  starter: { name: "Starter", blurb: "For independent bookkeepers with a few clients.", monthlyPages: 100 },
  pro: { name: "Pro", blurb: "For accountants handling invoices for many clients.", monthlyPages: 1_000 },
  business: { name: "Business", blurb: "For accounting firms and accounts-payable teams.", monthlyPages: 5_000 },
};

/** What each plan includes. Only list things the product actually does today. */
export const FEATURES: { label: string; plans: readonly PlanId[] }[] = [
  { label: "Invoice and line-item extraction", plans: PLAN_IDS },
  { label: "Digital and scanned PDFs (AI extraction)", plans: PLAN_IDS },
  { label: "Validation flags for totals, dates and duplicates", plans: PLAN_IDS },
  { label: "Review and correct before export", plans: PLAN_IDS },
  { label: "Excel and CSV exports", plans: PLAN_IDS },
  { label: "Batch uploads", plans: PLAN_IDS },
  { label: "Document and export history", plans: PLAN_IDS },
];

/** Monthly price in whole US dollars, by plan and tier. */
export const USD_PRICES: Record<PlanId, Record<Tier, number>> = {
  starter: { 1: 9, 2: 7, 3: 5, 4: 4 },
  pro: { 1: 29, 2: 21, 3: 16, 4: 12 },
  business: { 1: 79, 2: 55, 3: 43, 4: 32 },
};

/** Countries with set local-currency display prices. Everyone else sees their tier's USD price (no exchange rates). */
export const LOCAL_PRICES: Partial<Record<string, { currency: Currency; prices: Record<PlanId, number> }>> = {
  IN: { currency: "INR", prices: { starter: 499, pro: 1_499, business: 3_999 } },
  GB: { currency: "GBP", prices: { starter: 8, pro: 25, business: 69 } },
};

/** ISO 3166-1 alpha-2 codes per tier. Countries not listed use DEFAULT_TIER. */
export const COUNTRY_TIERS: Record<Tier, readonly string[]> = {
  1: ["US", "GB", "CA", "AU", "NZ", "DE", "FR", "NL", "CH"],
  2: ["ES", "PT", "PL", "CZ", "AE", "SA", "KR"],
  3: ["BR", "MX", "TR", "ZA", "MY", "TH", "ID", "PH"],
  4: ["IN", "PK", "BD", "NP", "LK"],
};
export const DEFAULT_TIER: Tier = 1;

const TIER_BY_COUNTRY = new Map(Object.entries(COUNTRY_TIERS).flatMap(([tier, codes]) => codes.map((c) => [c, Number(tier) as Tier])));

const normalize = (country?: string | null) => (country && /^[a-z]{2}$/i.test(country.trim()) ? country.trim().toUpperCase() : null);

export function tierFor(country?: string | null): Tier {
  return TIER_BY_COUNTRY.get(normalize(country) ?? "") ?? DEFAULT_TIER;
}

export function formatPrice(amount: number, currency: Currency) {
  const cents = !Number.isInteger(amount);
  return new Intl.NumberFormat(currency === "INR" ? "en-IN" : "en-US", {
    style: "currency", currency, currencyDisplay: "narrowSymbol", minimumFractionDigits: cents ? 2 : 0, maximumFractionDigits: cents ? 2 : 0,
  }).format(amount);
}

/** Charged prices end in .99 and are never rounded up: 9 → 8.99, 95.88 → 94.99. Rounded to cents to drop float noise. */
export const charmPrice = (n: number) => Math.round((Math.floor(n) - 0.01) * 100) / 100;

/** Effective price per page, e.g. "$0.029" or "₹1.5", so the bigger plans' better value is visible at a glance. */
export function perPageLabel(amount: number, pages: number, currency: Currency) {
  return new Intl.NumberFormat(currency === "INR" ? "en-IN" : "en-US", {
    style: "currency", currency, currencyDisplay: "narrowSymbol", maximumSignificantDigits: 2,
  }).format(amount / pages);
}

export type YearlyPrice = { amount: number; label: string; perMonthLabel: string; perPage: string; priceKey: string };
export type PlanPrice = { plan: PlanId; amount: number; currency: Currency; label: string; perPage: string; priceKey: string; yearly: YearlyPrice };
export type RegionalPricing = { country: string | null; tier: Tier; currency: Currency; localCurrency: boolean; prices: Record<PlanId, PlanPrice> };

/** Prices to display for a country (unknown or missing country = Tier 1 in USD). */
export function regionalPricing(country?: string | null): RegionalPricing {
  const code = normalize(country);
  const tier = tierFor(code);
  const local = code ? LOCAL_PRICES[code] : undefined;
  const currency = local?.currency ?? "USD";
  const prices = Object.fromEntries(PLAN_IDS.map((plan) => {
    const list = local ? local.prices[plan] : USD_PRICES[plan][tier];
    const amount = charmPrice(list);
    // Stable key per distinct price, e.g. "pro-t4-usd-month" or "pro-in-inr-month".
    const keyBase = `${plan}-${local ? code!.toLowerCase() : `t${tier}`}-${currency.toLowerCase()}`;
    const pages = PLANS[plan].monthlyPages;
    const exactYear = list * YEARLY_MONTHS_CHARGED; // 12 months minus the free ones, from the list price
    const year = charmPrice(exactYear);
    // Per-month equivalent is shown exact (no .99), e.g. 90 / 12 = 7.50.
    const yearly = { amount: year, label: formatPrice(year, currency), perMonthLabel: formatPrice(Math.round((exactYear / 12) * 100) / 100, currency), perPage: perPageLabel(exactYear, pages * 12, currency), priceKey: `${keyBase}-year` };
    return [plan, { plan, amount, currency, label: formatPrice(amount, currency), perPage: perPageLabel(amount, pages, currency), priceKey: `${keyBase}-${BILLING_INTERVAL}`, yearly }];
  })) as Record<PlanId, PlanPrice>;
  return { country: code, tier, currency, localCurrency: Boolean(local), prices };
}

/** Pages a month for signed-in users with no live paid plan. */
export const FREE_MONTHLY_PAGES = 10;

/** One RegionalPricing per distinct price region (each tier in USD, plus each local currency): every priceKey sold. */
export function allRegionalPricing(): RegionalPricing[] {
  const tierCountries = Object.values(COUNTRY_TIERS).map((codes) => codes.find((c) => !LOCAL_PRICES[c])!);
  return [...tierCountries, ...Object.keys(LOCAL_PRICES)].map((c) => regionalPricing(c));
}

/** How moving from `current` to `target` reads on a button. */
export function planChange(current: PlanId | null, target: PlanId): "current" | "upgrade" | "downgrade" | "choose" {
  if (!current) return "choose";
  if (current === target) return "current";
  return PLAN_IDS.indexOf(target) > PLAN_IDS.indexOf(current) ? "upgrade" : "downgrade";
}

export const countryName = (code: string | null) => (code ? (new Intl.DisplayNames(["en"], { type: "region" }).of(code) ?? code) : null);

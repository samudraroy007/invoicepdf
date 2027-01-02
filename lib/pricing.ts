// Single source of truth for plans, regional prices and limits. Components read from here; never hard-code a price.
//
// Display: pages get prices via getDisplayPricing() (lib/display-pricing.ts), which resolves the country server-side
// from request headers. Visitors cannot choose a country.
//
// Future checkout (not built): the client may only say which plan it wants, validated against PLAN_IDS. The server must
// resolve and verify the billing country itself (IP alone is not proof), call regionalPricing() with that country, and
// map the resulting `priceKey` to the payment provider's plan ID from a server-side table. Never accept a country, tier,
// price, priceKey or provider plan ID sent by the browser. Nothing here depends on a payment provider.

export const PLAN_IDS = ["starter", "pro", "business", "api"] as const;
export type PlanId = (typeof PLAN_IDS)[number];
/** The plans shown as the three web-app cards; the API plan has its own card. */
export const WEB_PLAN_IDS = ["starter", "pro", "business"] as const satisfies readonly PlanId[];
export type Tier = 1 | 2 | 3 | 4;
export type Currency = "USD" | "INR" | "GBP";

export const BILLING_INTERVAL = "month" as const;
/** Yearly plans charge this many months up front: "2 months free". Shown as a toggle on the same three cards. */
export const YEARLY_MONTHS_CHARGED = 10;
export const RECOMMENDED_PLAN: PlanId = "pro";

export const PLANS: Record<PlanId, { name: string; blurb: string; monthlyPages: number }> = {
  starter: { name: "Starter", blurb: "For independent bookkeepers with a few clients.", monthlyPages: 150 },
  pro: { name: "Pro", blurb: "For accountants handling invoices for many clients.", monthlyPages: 350 },
  business: { name: "Business", blurb: "For accounting firms and accounts-payable teams.", monthlyPages: 1_200 },
  api: { name: "API", blurb: "For developers adding invoice extraction to their own software.", monthlyPages: 2_000 },
};

/** What a plan unlocks beyond pages. Checked on the server (lib/owner.ts); the pricing pages show the same values.
 * users: Infinity = unlimited team members. api: API keys (lib/api-keys.ts). */
export type Perks = { users: number; retentionDays: number; clientFolders: boolean; templates: boolean; integrations: boolean; api: boolean };
export const FREE_PERKS: Perks = { users: 1, retentionDays: 3, clientFolders: false, templates: false, integrations: false, api: false };
export const PERKS: Record<PlanId, Perks> = {
  starter: { users: Infinity, retentionDays: 90, clientFolders: false, templates: false, integrations: false, api: false },
  pro: { users: Infinity, retentionDays: 365, clientFolders: true, templates: true, integrations: true, api: false },
  business: { users: Infinity, retentionDays: 730, clientFolders: true, templates: true, integrations: true, api: true },
  api: { users: Infinity, retentionDays: 365, clientFolders: false, templates: false, integrations: false, api: true },
};
export const perksOf = (plan: PlanId | null): Perks => (plan ? PERKS[plan] : FREE_PERKS);
const keptFor = (d: number) => (d % 365 === 0 ? `${d / 365 === 1 ? "1 year" : `${d / 365} years`}` : `${d} days`);
/** "3 days without a paid plan, 90 days on Starter, …": the legal pages quote it. */
export const RETENTION_SUMMARY = `${keptFor(FREE_PERKS.retentionDays)} without a paid plan, ` +
  PLAN_IDS.map((p, i) => `${i === PLAN_IDS.length - 1 ? "and " : ""}${keptFor(PERKS[p].retentionDays)} on ${PLANS[p].name}`).join(", ");

/** What each plan includes. Only list things the product actually does today. */
export const FEATURES: { label: string; plans: readonly PlanId[] }[] = [
  { label: "Invoice and line-item extraction", plans: PLAN_IDS },
  { label: "Digital and scanned PDFs, JPG and PNG photos (AI extraction)", plans: PLAN_IDS },
  { label: "Checks for totals, dates and duplicates", plans: PLAN_IDS },
  { label: "GSTIN, VAT number, HSN and GST rate checks", plans: PLAN_IDS },
  { label: "Review and correct before export", plans: PLAN_IDS },
  { label: "Excel and CSV exports", plans: PLAN_IDS },
  { label: "Batch uploads", plans: PLAN_IDS },
  { label: "Client folders", plans: ["pro", "business"] },
  { label: "Saved export templates", plans: ["pro", "business"] },
  { label: "Tally, Zoho Books, QuickBooks and Xero exports", plans: ["pro", "business"] },
  { label: "Remembers each supplier's account or ledger", plans: ["pro", "business"] },
  { label: "Unused pages carry over one month", plans: PLAN_IDS },
  { label: "API access", plans: ["business", "api"] },
  { label: "Webhooks for Zapier, Make and your own software", plans: ["business", "api"] },
  // Not listed until the server has their keys: emailing invoices in, sending straight to Xero and QuickBooks.
];

/** Monthly price in whole US dollars, by plan and tier. */
export const USD_PRICES: Record<PlanId, Record<Tier, number>> = {
  starter: { 1: 39, 2: 28, 3: 21, 4: 16 },
  pro: { 1: 79, 2: 57, 3: 43, 4: 33 },
  business: { 1: 159, 2: 115, 3: 87, 4: 66 },
  api: { 1: 199, 2: 199, 3: 199, 4: 199 }, // one price everywhere, like rival API plans
};

/** One-time page top-up: this many pages, usable in the UTC month it was bought in; unused ones carry over one month. Paid plans only. */
export const TOPUP_PAGES = 100;
export const TOPUP_USD: Record<Tier, number> = { 1: 25, 2: 18, 3: 14, 4: 10 };
export const TOPUP_LOCAL: Partial<Record<string, number>> = { IN: 1_299, GB: 20 };

/** Bank statements add-on, per month, added to any plan. Sold as a plan variant ("pro-bank-…" price keys), so one subscription carries both. */
export const BANK_ADDON_USD: Record<Tier, number> = { 1: 25, 2: 18, 3: 14, 4: 10 };
export const BANK_ADDON_LOCAL: Partial<Record<string, number>> = { IN: 1_299, GB: 20 };

/** Countries with set local-currency display prices. Everyone else sees their tier's USD price (no exchange rates). */
export const LOCAL_PRICES: Partial<Record<string, { currency: Currency; prices: Record<PlanId, number> }>> = {
  IN: { currency: "INR", prices: { starter: 1_999, pro: 4_499, business: 8_999, api: 16_999 } },
  GB: { currency: "GBP", prices: { starter: 32, pro: 65, business: 129, api: 159 } },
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
/** The plan with the bank statements add-on: what is charged, and its own price keys. */
export type BankVariant = { amount: number; label: string; priceKey: string; yearly: { amount: number; label: string; priceKey: string } };
export type PlanPrice = { plan: PlanId; amount: number; currency: Currency; label: string; perPage: string; priceKey: string; yearly: YearlyPrice; bank: BankVariant };
export type RegionalPricing = { country: string | null; tier: Tier; currency: Currency; localCurrency: boolean; prices: Record<PlanId, PlanPrice>; bankAddOn: { amount: number; label: string }; topUp: { amount: number; label: string } };

/** Prices to display for a country (unknown or missing country = Tier 1 in USD). */
export function regionalPricing(country?: string | null): RegionalPricing {
  const code = normalize(country);
  const tier = tierFor(code);
  const local = code ? LOCAL_PRICES[code] : undefined;
  const currency = local?.currency ?? "USD";
  const addOn = (local ? BANK_ADDON_LOCAL[code!] : undefined) ?? BANK_ADDON_USD[tier];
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
    const bankBase = keyBase.replace(`${plan}-`, `${plan}-bank-`);
    const withBank = charmPrice(list + addOn), withBankYear = charmPrice((list + addOn) * YEARLY_MONTHS_CHARGED);
    const bank = { amount: withBank, label: formatPrice(withBank, currency), priceKey: `${bankBase}-${BILLING_INTERVAL}`,
      yearly: { amount: withBankYear, label: formatPrice(withBankYear, currency), priceKey: `${bankBase}-year` } };
    return [plan, { plan, amount, currency, label: formatPrice(amount, currency), perPage: perPageLabel(amount, pages, currency), priceKey: `${keyBase}-${BILLING_INTERVAL}`, yearly, bank }];
  })) as Record<PlanId, PlanPrice>;
  const topUp = (local ? TOPUP_LOCAL[code!] : undefined) ?? TOPUP_USD[tier];
  return { country: code, tier, currency, localCurrency: Boolean(local), prices, bankAddOn: { amount: addOn, label: formatPrice(addOn, currency) }, topUp: { amount: topUp, label: formatPrice(topUp, currency) } };
}

/** Pages a month for signed-in users with no live paid plan (same as Parseur's free plan). */
export const FREE_MONTHLY_PAGES = 20;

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

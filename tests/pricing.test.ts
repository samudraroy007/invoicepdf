import assert from "node:assert/strict";
import { test } from "node:test";
import type { AsyncLocalStorage } from "node:async_hooks";
import { COUNTRY_TIERS, LOCAL_PRICES, PLAN_IDS, PLANS, RECOMMENDED_PLAN, charmPrice, planChange, regionalPricing, tierFor } from "../lib/pricing.ts";
import fs from "node:fs";
import { detectCountry, regionLabel, resolveDisplayPricing } from "../lib/region.ts";
import type { Doc } from "../lib/schema.ts";
import { pagesThisMonth } from "../lib/usage.ts";

const labels = (country: string | null) => PLAN_IDS.map((p) => regionalPricing(country).prices[p].label);

test("country tiers: listed countries map to their tier, everything else to Tier 1", () => {
  assert.equal(tierFor("US"), 1);
  assert.equal(tierFor("es"), 2);
  assert.equal(tierFor("BR"), 3);
  assert.equal(tierFor("PK"), 4);
  for (const unknown of ["JP", "XX", "", null, undefined, "india", "1N"]) assert.equal(tierFor(unknown), 1, String(unknown));

  const all = Object.values(COUNTRY_TIERS).flat();
  assert.equal(new Set(all).size, all.length, "a country is listed in two tiers");
});

test("regional prices: tier USD prices, with INR for India and GBP for the UK", () => {
  assert.deepEqual(labels("US"), ["$38.99", "$78.99", "$158.99", "$198.99"]);
  assert.deepEqual(labels("PL"), ["$27.99", "$56.99", "$114.99", "$198.99"]);
  assert.deepEqual(labels("MX"), ["$20.99", "$42.99", "$86.99", "$198.99"]);
  assert.deepEqual(labels("BD"), ["$15.99", "$32.99", "$65.99", "$198.99"]);
  assert.deepEqual(labels("IN"), ["₹1,998.99", "₹4,498.99", "₹8,998.99", "₹16,998.99"]);
  assert.deepEqual(labels("GB"), ["£31.99", "£64.99", "£128.99", "£158.99"]);
  assert.deepEqual(labels(null), ["$38.99", "$78.99", "$158.99", "$198.99"]);

  const perPage = (country: string | null) => PLAN_IDS.map((p) => regionalPricing(country).prices[p].perPage);
  assert.deepEqual(perPage("US"), ["$0.26", "$0.23", "$0.13", "$0.099"]);
  assert.deepEqual(perPage("IN"), ["₹13", "₹13", "₹7.5", "₹8.5"]);

  const india = regionalPricing("in");
  assert.equal(india.tier, 4);
  assert.equal(india.currency, "INR");
  assert.equal(india.localCurrency, true);
  assert.equal(regionalPricing("PK").localCurrency, false);
});

test("yearly: 10 months up front, shown per month on the same three cards", () => {
  const yearly = (country: string | null) => PLAN_IDS.map((p) => regionalPricing(country).prices[p].yearly);
  assert.deepEqual(yearly("US").map((y) => [y.label, y.perMonthLabel]), [["$389.99", "$32.50"], ["$789.99", "$65.83"], ["$1,589.99", "$132.50"], ["$1,989.99", "$165.83"]]);
  assert.deepEqual(yearly("IN").map((y) => [y.label, y.perMonthLabel]), [["₹19,989.99", "₹1,665.83"], ["₹44,989.99", "₹3,749.17"], ["₹89,989.99", "₹7,499.17"], ["₹1,69,989.99", "₹14,165.83"]]);
  assert.deepEqual(yearly("GB").map((y) => y.perMonthLabel), ["£26.67", "£54.17", "£107.50", "£132.50"]);
  // .99 never rounds up
  assert.deepEqual([9, 95.88, 7.5, 8, 108].map(charmPrice), [8.99, 94.99, 6.99, 7.99, 107.99]);
  assert.equal(regionalPricing("IN").prices.pro.yearly.priceKey, "pro-in-inr-year");
});

test("each distinct price has a stable, unique key for mapping to payment-provider plans later", () => {
  const countries = [...Object.values(COUNTRY_TIERS).flat(), "JP"];
  const byKey = new Map<string, string>();
  for (const c of countries)
    for (const p of Object.values(regionalPricing(c).prices)) {
      const value = `${p.amount} ${p.currency}`;
      assert.equal(byKey.get(p.priceKey) ?? value, value, `${p.priceKey} maps to two different prices`);
      byKey.set(p.priceKey, value);
    }
  assert.equal(regionalPricing("NP").prices.pro.priceKey, "pro-t4-usd-month");
  assert.equal(regionalPricing("IN").prices.pro.priceKey, "pro-in-inr-month");
  assert.equal(byKey.size, PLAN_IDS.length * (4 + Object.keys(LOCAL_PRICES).length));
});

test("plans: proposed limits, recommended plan and upgrade/downgrade labels", () => {
  assert.deepEqual(PLAN_IDS.map((p) => PLANS[p].monthlyPages), [150, 350, 1200, 2000]);
  assert.equal(RECOMMENDED_PLAN, "pro");
  assert.equal(planChange(null, "pro"), "choose");
  assert.equal(planChange("starter", "pro"), "upgrade");
  assert.equal(planChange("business", "pro"), "downgrade");
  assert.equal(planChange("pro", "pro"), "current");
});

const h = (init: Record<string, string>) => new Headers(init);

/** Runs fn as if inside a Netlify function whose platform geo says `code` (what getContext() reads). */
function onNetlify<T>(code: string | undefined, fn: () => T): T {
  const store = (globalThis as Record<symbol, AsyncLocalStorage<unknown>>)[Symbol.for("@netlify/functions/request-context-store")];
  return store.run({ context: { geo: code ? { country: { code } } : {} } }, fn);
}
/** Runs fn with process.env.VERCEL set, as on Vercel. */
function onVercel<T>(fn: () => T): T {
  process.env.VERCEL = "1";
  try { return fn(); } finally { delete process.env.VERCEL; }
}
const prod = (init: Record<string, string>) => detectCountry(h(init), undefined, false);

test("detection: Netlify's platform geo sets the country; client headers can't override it", () => {
  assert.deepEqual(onNetlify("in", () => detectCountry(h({ "x-vercel-ip-country": "PK", "accept-language": "en-US" }))), { country: "IN", source: "ip" });
  assert.deepEqual(onNetlify("IN", () => resolveDisplayPricing(h({}))).pricing.currency, "INR");
  assert.deepEqual(onNetlify("XX", () => detectCountry(h({}), undefined, false)), { country: null, source: "default" });
  assert.deepEqual(onNetlify(undefined, () => detectCountry(h({ "accept-language": "en-PK" }), undefined, false)), { country: null, source: "default" });
});

test("detection: spoofed edge headers are ignored off their own host", () => {
  // Not on Vercel and no Cloudflare in front of us: anyone can send these.
  assert.deepEqual(prod({ "x-vercel-ip-country": "PK" }), { country: null, source: "default" });
  assert.deepEqual(prod({ "cf-ipcountry": "PK" }), { country: null, source: "default" });
  assert.deepEqual(onNetlify("US", () => detectCountry(h({ "x-vercel-ip-country": "PK", "cf-ipcountry": "PK" }))), { country: "US", source: "ip" });
  // On Vercel, Vercel's own header is trusted.
  assert.deepEqual(onVercel(() => detectCountry(h({ "x-vercel-ip-country": "in", "accept-language": "en-US" }))), { country: "IN", source: "ip" });
  assert.deepEqual(onVercel(() => prod({ "x-vercel-ip-country": "garbage", "accept-language": "en-PK" })), { country: null, source: "default" });
});

test("detection: Accept-Language never changes the production price", () => {
  for (const lang of ["en-PK", "hi-IN", "en-GB,en;q=0.9"]) {
    assert.deepEqual(prod({ "accept-language": lang }), { country: null, source: "default" });
    assert.equal(onNetlify(undefined, () => detectCountry(h({ "accept-language": lang }), undefined, false)).country, null);
  }
});

test("detection (development only): browser language when no IP country is available, then Tier 1", () => {
  assert.deepEqual(detectCountry(h({ "accept-language": "en-GB,en;q=0.9" }), undefined, true), { country: "GB", source: "language" });
  assert.deepEqual(detectCountry(h({ "accept-language": "hi-IN" }), "XX", true), { country: "IN", source: "language" });
  assert.deepEqual(detectCountry(h({ "accept-language": "zh-Hant-TW" }), undefined, true), { country: "TW", source: "language" });
  assert.deepEqual(detectCountry(h({ "accept-language": "en, fr" }), undefined, true), { country: null, source: "default" });
  assert.deepEqual(detectCountry(h({}), undefined, true), { country: null, source: "default" });
  // Tor exit: no location, and a browser-language guess must not unlock cheaper prices.
  assert.deepEqual(detectCountry(h({ "accept-language": "en-IN" }), "T1", true), { country: null, source: "default" });
  assert.deepEqual(resolveDisplayPricing(h({})).pricing.prices.pro.label, "$78.99");
});

test("no manual override: query strings, cookies and custom headers are ignored", () => {
  const tried = h({
    cookie: "country=IN; tier=4", "x-country": "IN", "x-pricing-tier": "4", "x-nf-geo": btoa(JSON.stringify({ country: { code: "IN" } })),
    referer: "https://example.test/pricing?country=IN", "x-forwarded-uri": "/pricing?country=IN",
  });
  const r = resolveDisplayPricing(tried);
  assert.equal(r.country, null);
  assert.equal(r.pricing.tier, 1);
  assert.equal(r.pricing.prices.starter.label, "$38.99");
  assert.equal(detectCountry.length, 1, "detectCountry takes only the request headers");
});

test("labels: only IP detection names a definite country; currency always shown", () => {
  const label = (code: string | undefined, init: Record<string, string> = {}) => onNetlify(code, () => resolveDisplayPricing(h(init))).label;
  assert.equal(label("IN"), "Pricing shown for India (INR)");
  assert.equal(label("GB"), "Pricing shown for United Kingdom (GBP)");
  assert.equal(label("PK"), "Pricing shown for Pakistan (USD)");
  assert.equal(label("JP"), "Pricing shown for Japan (USD)");
  assert.equal(regionLabel("IN", "language", "INR"), "Estimated pricing based on your browser region: India (INR)");
  assert.equal(label(undefined), "Standard international pricing (USD)");
  assert.equal(regionLabel(null, "ip", "USD"), "Standard international pricing (USD)");
});

test("consistency: landing, /pricing and /app/billing all use the one server-side resolver", () => {
  const pages = ["app/(marketing)/page.tsx", "app/(marketing)/pricing/page.tsx", "app/app/billing/page.tsx"];
  for (const file of pages) {
    const src = fs.readFileSync(file, "utf8");
    assert.match(src, /await getDisplayPricing\(\)/, `${file} must use getDisplayPricing()`);
    assert.doesNotMatch(src, /detectCountry|regionalPricing\(|searchParams|cookies\(/, `${file} must not resolve the country itself`);
  }
  // Same request headers give identical prices and labels wherever they are rendered.
  const req = { "x-vercel-ip-country": "BD", "accept-language": "en-US" };
  assert.deepEqual(resolveDisplayPricing(h(req)), resolveDisplayPricing(h(req)));
  assert.match(fs.readFileSync("app/api/billing/subscribe/route.ts", "utf8"), /resolveDisplayPricing\(req\.headers\)/, "checkout must use the display resolver");
});

test("no country picker or client-side detection anywhere in the UI", () => {
  const files = ["app", "components"].flatMap((dir) => fs.readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".tsx")).map((f) => `${dir}/${f}`));
  for (const file of files) {
    const src = fs.readFileSync(file, "utf8");
    assert.doesNotMatch(src, /name="country"|RegionPicker|navigator\.languages?|Intl\.DateTimeFormat\(\)\.resolvedOptions|geolocation/, file);
  }
});

test("usage counts pages of documents uploaded this calendar month", () => {
  const doc = (createdAt: string, pages: number) => ({ createdAt, pages }) as Doc;
  const docs = [doc("2026-11-01T00:00:00Z", 3), doc("2026-11-21T10:00:00Z", 2), doc("2026-10-31T23:59:59Z", 7)];
  assert.equal(pagesThisMonth(docs, new Date("2026-11-22T12:00:00Z")), 5);
  assert.equal(pagesThisMonth([], new Date("2026-11-22T12:00:00Z")), 0);
});

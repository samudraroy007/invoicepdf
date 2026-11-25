import assert from "node:assert/strict";
import { test } from "node:test";
import { COUNTRY_TIERS, LOCAL_PRICES, PLAN_IDS, PLANS, RECOMMENDED_PLAN, planChange, regionalPricing, tierFor } from "../lib/pricing.ts";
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
  assert.deepEqual(labels("US"), ["$9", "$29", "$79"]);
  assert.deepEqual(labels("PL"), ["$7", "$21", "$55"]);
  assert.deepEqual(labels("MX"), ["$5", "$16", "$43"]);
  assert.deepEqual(labels("BD"), ["$4", "$12", "$32"]);
  assert.deepEqual(labels("IN"), ["₹499", "₹1,499", "₹3,999"]);
  assert.deepEqual(labels("GB"), ["£8", "£25", "£69"]);
  assert.deepEqual(labels(null), ["$9", "$29", "$79"]);

  const india = regionalPricing("in");
  assert.equal(india.tier, 4);
  assert.equal(india.currency, "INR");
  assert.equal(india.localCurrency, true);
  assert.equal(regionalPricing("PK").localCurrency, false);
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
  assert.deepEqual(PLAN_IDS.map((p) => PLANS[p].monthlyPages), [100, 1000, 5000]);
  assert.equal(RECOMMENDED_PLAN, "pro");
  assert.equal(planChange(null, "pro"), "choose");
  assert.equal(planChange("starter", "pro"), "upgrade");
  assert.equal(planChange("business", "pro"), "downgrade");
  assert.equal(planChange("pro", "pro"), "current");
});

const h = (init: Record<string, string>) => new Headers(init);

test("detection: Vercel IP country first, then Cloudflare", () => {
  assert.deepEqual(detectCountry(h({ "x-vercel-ip-country": "IN", "cf-ipcountry": "GB", "accept-language": "en-US" })), { country: "IN", source: "ip" });
  assert.deepEqual(detectCountry(h({ "CF-IPCountry": "pk", "accept-language": "en-GB" })), { country: "PK", source: "ip" });
  assert.deepEqual(detectCountry(h({ "x-vercel-ip-country": "XX", "cf-ipcountry": "BR" })), { country: "BR", source: "ip" });
  assert.deepEqual(detectCountry(h({ "x-vercel-ip-country": "garbage", "cf-ipcountry": "MX" })), { country: "MX", source: "ip" });
});

test("detection: browser language only when no IP country is available, then Tier 1", () => {
  assert.deepEqual(detectCountry(h({ "accept-language": "en-GB,en;q=0.9" })), { country: "GB", source: "language" });
  assert.deepEqual(detectCountry(h({ "cf-ipcountry": "XX", "accept-language": "hi-IN" })), { country: "IN", source: "language" });
  assert.deepEqual(detectCountry(h({ "accept-language": "zh-Hant-TW" })), { country: "TW", source: "language" });
  assert.deepEqual(detectCountry(h({ "accept-language": "en, fr" })), { country: null, source: "default" });
  assert.deepEqual(detectCountry(h({})), { country: null, source: "default" });
  // Tor exit: no location, and a browser-language guess must not unlock cheaper prices.
  assert.deepEqual(detectCountry(h({ "cf-ipcountry": "T1", "accept-language": "en-IN" })), { country: null, source: "default" });
  assert.deepEqual(resolveDisplayPricing(h({})).pricing.prices.pro.label, "$29");
});

test("no manual override: query strings, cookies and custom headers are ignored", () => {
  const tried = h({
    cookie: "country=IN; tier=4", "x-country": "IN", "x-pricing-tier": "4",
    referer: "https://example.test/pricing?country=IN", "x-forwarded-uri": "/pricing?country=IN",
  });
  const r = resolveDisplayPricing(tried);
  assert.equal(r.country, null);
  assert.equal(r.pricing.tier, 1);
  assert.equal(r.pricing.prices.starter.label, "$9");
  assert.equal(detectCountry.length, 1, "detectCountry takes only the request headers");
});

test("labels: only IP detection names a definite country; currency always shown", () => {
  const label = (init: Record<string, string>) => resolveDisplayPricing(h(init)).label;
  assert.equal(label({ "x-vercel-ip-country": "IN" }), "Pricing shown for India (INR)");
  assert.equal(label({ "cf-ipcountry": "GB" }), "Pricing shown for United Kingdom (GBP)");
  assert.equal(label({ "x-vercel-ip-country": "PK" }), "Pricing shown for Pakistan (USD)");
  assert.equal(label({ "x-vercel-ip-country": "JP" }), "Pricing shown for Japan (USD)");
  assert.equal(label({ "accept-language": "en-IN" }), "Estimated pricing based on your browser region: India (INR)");
  assert.equal(label({}), "Standard international pricing (USD)");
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

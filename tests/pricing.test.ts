import assert from "node:assert/strict";
import { test } from "node:test";
import { COUNTRY_TIERS, LOCAL_PRICES, PLAN_IDS, PLANS, RECOMMENDED_PLAN, planChange, regionalPricing, tierFor } from "../lib/pricing.ts";
import { detectCountry } from "../lib/region.ts";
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

test("country detection: chosen, then IP header, then browser language region, else none", () => {
  const h = (init: Record<string, string>) => new Headers(init);
  assert.deepEqual(detectCountry(h({ "x-vercel-ip-country": "IN" }), "gb"), { country: "GB", source: "chosen" });
  assert.deepEqual(detectCountry(h({ "x-vercel-ip-country": "IN" }), "other"), { country: null, source: "chosen" });
  assert.deepEqual(detectCountry(h({ "x-vercel-ip-country": "IN", "accept-language": "en-US" })), { country: "IN", source: "location" });
  assert.deepEqual(detectCountry(h({ "cf-ipcountry": "XX", "accept-language": "en-GB,en;q=0.9" })), { country: "GB", source: "language" });
  assert.deepEqual(detectCountry(h({ "accept-language": "zh-Hant-TW" })), { country: "TW", source: "language" });
  assert.deepEqual(detectCountry(h({ "accept-language": "en, fr" })), { country: null, source: "default" });
  assert.deepEqual(detectCountry(h({}), "<script>"), { country: null, source: "default" });
});

test("usage counts pages of documents uploaded this calendar month", () => {
  const doc = (createdAt: string, pages: number) => ({ createdAt, pages }) as Doc;
  const docs = [doc("2026-11-01T00:00:00Z", 3), doc("2026-11-21T10:00:00Z", 2), doc("2026-10-31T23:59:59Z", 7)];
  assert.equal(pagesThisMonth(docs, new Date("2026-11-22T12:00:00Z")), 5);
  assert.equal(pagesThisMonth([], new Date("2026-11-22T12:00:00Z")), 0);
});

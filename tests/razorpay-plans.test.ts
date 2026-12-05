// Every price we sell needs a Razorpay plan. Fails until `node --env-file=.env.local scripts/razorpay-plans.mjs` has run
// with the test keys (and again whenever a price in lib/pricing.ts changes).
import assert from "node:assert/strict";
import { test } from "node:test";
import { allRegionalPricing } from "../lib/pricing.ts";
import plans from "../lib/razorpay-plans.json" with { type: "json" };

test("every priceKey has a Razorpay plan id in the test section", () => {
  const keys = allRegionalPricing().flatMap((r) => Object.values(r.prices).flatMap((p) => [p.priceKey, p.yearly.priceKey]));
  assert.equal(new Set(keys).size, 36, "6 regions x 3 plans x 2 intervals");
  const missing = keys.filter((k) => !/^plan_\w+$/.test((plans.test as Record<string, string>)[k] ?? ""));
  assert.deepEqual(missing, [], "run scripts/razorpay-plans.mjs with the rzp_test_ keys");
});

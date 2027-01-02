// Creates (or reuses) one Razorpay plan per priceKey and writes lib/razorpay-plans.json. Run by hand:
//   node --env-file=.env.local scripts/razorpay-plans.mjs
// Idempotent: a plan is reused when its notes.price_key, amount, currency and period all match. Razorpay plans can't be
// edited, so a changed price gets a new plan (the old one stays, unused). Test keys write the "test" section, live keys "live".
import fs from "node:fs";
import { allRegionalPricing } from "../lib/pricing.ts";

const API = "https://api.razorpay.com/v1";
const FILE = new URL("../lib/razorpay-plans.json", import.meta.url);
const key = process.env.RAZORPAY_KEY_ID ?? "";
const secret = process.env.RAZORPAY_KEY_SECRET ?? "";
const mode = key.startsWith("rzp_test_") ? "test" : key.startsWith("rzp_live_") ? "live" : null;
if (!mode || !secret) {
  console.error("Set RAZORPAY_KEY_ID (rzp_test_… or rzp_live_…) and RAZORPAY_KEY_SECRET, e.g. node --env-file=.env.local scripts/razorpay-plans.mjs");
  process.exit(1);
}
const auth = "Basic " + Buffer.from(`${key}:${secret}`).toString("base64");

async function api(path, body) {
  const res = await fetch(API + path, {
    method: body ? "POST" : "GET",
    headers: { authorization: auth, ...(body && { "content-type": "application/json" }) },
    body: body && JSON.stringify(body),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`Razorpay ${path}: ${res.status} ${json?.error?.description ?? ""}`);
  return json;
}

// Every existing plan of ours (the account is shared, so only notes.app = invoicepdf counts).
const existing = [];
for (let skip = 0; ; skip += 100) {
  const page = await api(`/plans?count=100&skip=${skip}`);
  existing.push(...page.items.filter((p) => p.notes?.app === "invoicepdf"));
  if (page.items.length < 100) break;
}

const wanted = allRegionalPricing().flatMap((r) => Object.values(r.prices).flatMap((p) => [
  { priceKey: p.priceKey, amount: p.amount, period: "monthly", currency: p.currency },
  { priceKey: p.yearly.priceKey, amount: p.yearly.amount, period: "yearly", currency: p.currency },
  { priceKey: p.bank.priceKey, amount: p.bank.amount, period: "monthly", currency: p.currency }, // with the bank statements add-on
  { priceKey: p.bank.yearly.priceKey, amount: p.bank.yearly.amount, period: "yearly", currency: p.currency },
]));

const map = {};
let created = 0;
for (const w of wanted) {
  const amount = Math.round(w.amount * 100); // smallest unit: paise / cents / pence
  const found = existing.find((p) => p.notes?.price_key === w.priceKey && p.item.amount === amount && p.item.currency === w.currency && p.period === w.period && p.interval === 1);
  if (found) { map[w.priceKey] = found.id; continue; }
  const plan = await api("/plans", {
    period: w.period, interval: 1,
    item: { name: `InvoicePulls ${w.priceKey}`, amount, currency: w.currency },
    notes: { app: "invoicepdf", price_key: w.priceKey },
  });
  map[w.priceKey] = plan.id;
  created++;
}

const all = fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, "utf8")) : { test: {}, live: {} };
all[mode] = Object.fromEntries(Object.entries(map).sort());
fs.writeFileSync(FILE, JSON.stringify(all, null, 2) + "\n");
console.log(`${mode}: ${wanted.length} plans (${created} created, ${wanted.length - created} reused). Wrote lib/razorpay-plans.json.`);

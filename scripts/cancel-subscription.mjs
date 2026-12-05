// Owner-run: cancels a customer's plan at the end of their paid period AND shows "Cancels on …" in the app.
// Use this (or the admin panel later), not the Razorpay Dashboard: Razorpay tells the app nothing about a Dashboard
// "end of cycle" cancel until the period is over, so the app would keep saying "Renews on …".
//
//   npm run cancel-subscription -- sub_XXXX            show what would happen, change nothing
//   npm run cancel-subscription -- sub_XXXX --apply    cancel it
//
// Find sub_XXXX in the Razorpay Dashboard (Subscriptions) or in Supabase (table subscriptions, provider_subscription_id).
// Reads .env.local. Needs RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY for the same site.
import { createClient } from "@supabase/supabase-js";
import { cancelSubscription, LIVE_STATUSES } from "../lib/billing.ts";

const [id, flag] = process.argv.slice(2);
if (!/^sub_[A-Za-z0-9]+$/.test(id ?? "")) {
  console.error("Usage: npm run cancel-subscription -- sub_XXXX [--apply]");
  process.exit(1);
}
const key = process.env.RAZORPAY_KEY_ID ?? "", secret = process.env.RAZORPAY_KEY_SECRET ?? "";
const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "", service = process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
if (!key || !secret || !url || !service) {
  console.error("Set RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.");
  process.exit(1);
}
const db = createClient(url, service, { auth: { persistSession: false, autoRefreshToken: false } });

const { data: sub, error } = await db.from("subscriptions").select("*").eq("provider_subscription_id", id).maybeSingle();
if (error) throw new Error(`Couldn't read subscriptions: ${error.message}`);
if (!sub) { console.error(`${id} isn't one of this app's subscriptions (wrong id, or keys for the other site?).`); process.exit(1); }
const end = sub.current_period_end ? new Date(sub.current_period_end).toUTCString().slice(5, 16) : "unknown";
console.log(`${id}: plan ${sub.plan}, status ${sub.status}, period ends ${end}, user ${sub.user_id}.`);
if (sub.cancel_at_period_end) { console.log("Already set to cancel. Nothing to do."); process.exit(0); }
if (!LIVE_STATUSES.includes(sub.status)) { console.log(`Status ${sub.status}: nothing to cancel.`); process.exit(0); }
const when = sub.status === "active" ? `at the end of the period (${end}); they keep access until then` : "now (nothing paid for this period)";
if (flag !== "--apply") { console.log(`Would cancel ${when}. Dry run: nothing changed. Add --apply to cancel.`); process.exit(0); }

await cancelSubscription(() => db, sub, async (path, body) => {
  const res = await fetch("https://api.razorpay.com/v1" + path, {
    method: "POST",
    headers: { authorization: "Basic " + Buffer.from(`${key}:${secret}`).toString("base64"), "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Razorpay: ${res.status} ${json?.error?.description ?? ""}`);
});
console.log(`Cancelled ${when}. The app now shows "Cancels on ${end}".`);

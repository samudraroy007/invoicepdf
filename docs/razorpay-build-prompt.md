# Task: add Razorpay subscriptions to InvoicePDF

Read `AGENTS.md` first. This is Next.js 16 and its APIs differ from older versions, so check `node_modules/next/dist/docs/` before writing route handlers. Read `docs/architecture.md` ("Billing: Razorpay Subscriptions"), `lib/pricing.ts`, `lib/display-pricing.ts`, `lib/placeholders.ts` and the `subscriptions` / `billing_events` tables in `supabase/migrations/20261122000000_initial_schema.sql`. The design there is already agreed; build it.

## Decisions already made (don't reopen them)
- **Razorpay Subscriptions with auto-renew, for every country.** International payments are already enabled on the account.
- **Prices come from `lib/pricing.ts`.** Each `priceKey` from `regionalPricing()` (e.g. `pro-in-inr-month`, `pro-t2-usd-year`) is one Razorpay plan: 6 regions × 3 plans × 2 intervals = 36 plans. Yearly uses `yearly.amount` / `yearly.priceKey`.
- **Anyone can buy, individuals included.** No VAT or GST handling and no business-only checkbox.
- **Messaging:** "Cancel anytime in one click." Renewal is automatic.
- **The Razorpay account is shared with another project** (business name "Lilcosmo"). Everything this app creates must be tagged, and the webhook must ignore anything that isn't ours.
- **Env vars already in `.env.local`:** `RAZORPAY_KEY_ID` (`rzp_test_…`), `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`. Server-only, never `NEXT_PUBLIC_`. Add the names (no values) to `.env.example`.

## Build this

1. **Plan setup script** (`scripts/razorpay-plans.mjs` or similar, run by hand). For every priceKey it creates the Razorpay plan through the API: name `invoicepdf-<priceKey>`, period monthly or yearly, interval 1, amount in the smallest unit (paise or cents), `notes: { app: "invoicepdf", price_key }`.
   - It must be **idempotent**: list the existing plans first and reuse one whose `notes.price_key` **and amount** match. If the amount changed, create a new plan (Razorpay plans can't be edited).
   - It writes the mapping to a committed, server-only file (e.g. `lib/razorpay-plans.json`) with separate `test` and `live` sections. The section is picked by whether the key starts with `rzp_test_` or `rzp_live_`.
   - Add a unit test that fails if any priceKey from `regionalPricing()` has no plan ID in the `test` section.

2. **`POST /api/billing/subscribe`**
   - Signed-in users only (`currentUser()`).
   - The body is `{ plan, interval }` only. Validate `plan` against `PLAN_IDS` and `interval` ∈ `month` | `year`, and ignore every other field.
   - Resolve the country **on the server**, the same way `getDisplayPricing()` does, then priceKey, then plan ID.
   - Refuse if the user already has a live subscription (`subscriptions_one_live_per_user`). Plan changes go through the change endpoint below.
   - Create the subscription with `notes: { app: "invoicepdf", user_id, plan, price_key }` and a long `total_count` (yearly: e.g. 10, monthly: 120).
   - Insert a `subscriptions` row with status `created`, `provider_plan_id` and `monthly_page_limit` from `PLANS`.
   - Return `{ subscriptionId, keyId }`.

3. **Checkout on `/app/billing`:** replace the disabled buttons with a client component that loads `https://checkout.razorpay.com/v1/checkout.js` and opens it with `subscription_id`.
   - Use the brand name from `lib` (`BRAND`), not the account's default name.
   - The success handler **grants nothing**. It shows "Activating…" and refreshes.
   - Keep the monthly/yearly toggle the pricing cards already have.

4. **`POST /api/webhooks/razorpay`**
   - Read the **raw** body (`req.text()`) and verify `x-razorpay-signature` with HMAC-SHA256 and `RAZORPAY_WEBHOOK_SECRET`, using `timingSafeEqual`. Reject a bad signature with 400.
   - Insert into `billing_events`, deduplicating on `x-razorpay-event-id`. If the event is already there, return 200.
   - Ignore (with 200) any event whose subscription doesn't have `notes.app === "invoicepdf"`.
   - Apply an event only if it's newer than `last_event_at` (events can arrive out of order). Use `supabaseAdmin`.
   - Handle: `subscription.authenticated`, `.activated`, `.charged` (move `current_period_start` / `current_period_end` forward), `.pending` (keep access while Razorpay retries), `.halted` (revoke), `.cancelled`, `.completed`, `.paused`, `.resumed`, `.updated`.
   - Write an `audit_log` row for activations and cancellations (ids and statuses only).
   - Always answer quickly with 2xx: Razorpay disables a webhook that keeps failing for 24 hours.

5. **Cancel and plan changes**
   - `POST /api/billing/cancel` cancels at the end of the current period (`cancel_at_cycle_end`), so the user keeps access until then. Show it as one button.
   - `POST /api/billing/change` changes plan or interval: **upgrade** takes effect immediately, **downgrade** takes effect at the end of the period (Razorpay's subscription update with `schedule_change_at`). Check Razorpay's current docs for which changes are allowed (e.g. a currency change isn't).
   - The webhook remains the only thing that writes the new plan to the database.

6. **Replace `MOCK_SUBSCRIPTION`** in `app/app/billing/page.tsx` and `app/app/settings/page.tsx` with the user's real row: plan, status, renewal date, and "cancels on <date>" when set. Remove the "Billing is not yet available" notices once it works.

7. **Page limits:** before a job is queued (`app/api/uploads/[id]/finalize` and wherever `documents` POST queues jobs), check that the user has a live subscription with `current_period_end > now()`, and that the pages used this period plus the new document's pages are ≤ `monthly_page_limit` (from `usage_records`). Reuse the existing `MONTHLY_PAGE_LIMIT` refusal path and its message style.
   - **Not decided yet:** what users without a plan get (a free tier, or nothing). Ask the user before changing current behaviour for them.

8. **Pages Razorpay needs for website approval:** add `/refund` (refund and cancellation policy: cancel anytime, access until the period ends; leave the refund terms as a clearly marked placeholder for the user to fill in) and `/contact`. Link both in `SiteFooter`. Update `/terms` with how auto-renewal works and how to cancel. Add "Cancel anytime in one click" near the pricing cards.

9. **Tests**
   - Signature verification: good, bad and tampered body.
   - Webhook: deduplication, ignoring out-of-order events, ignoring foreign `notes.app`.
   - Subscribe route: rejects unknown plans and ignores any price, plan ID or country sent by the browser.
   - priceKey → plan ID coverage.
   - The page-limit check.
   - Run the existing test suite and the typecheck.

## Rules
- Never trust the browser for price, country, plan ID or status. Only the verified webhook grants access.
- Smallest change that does the job. Reuse what's in `lib/` and follow its patterns. Use the official `razorpay` npm package unless a few lines of `fetch` are simpler.
- Check Razorpay's current API docs for field names and limits; don't rely on memory.
- Don't commit or push unless asked.
- I'm not a payments expert: explain things to me in short, simple words. When something needs me (Netlify env vars, running the plan script, adding the webhook in the dashboard, test payments, going live), give numbered click-by-click steps.

## Done means
In Razorpay Test mode on a deployed preview:
- I can subscribe from `/app/billing` with a test card or UPI `success@razorpay`.
- The webhook marks the subscription active.
- The billing page shows the real plan and renewal date.
- Cancel works.
- An upload over the page limit is refused.

Finish with the list of steps I need to do myself.

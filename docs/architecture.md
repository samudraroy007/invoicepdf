# SaaS architecture plan

Status as of Stage 1. Stack: Vercel · Supabase (Postgres, Auth, private Storage) · Razorpay · Next.js 16 App Router · Anthropic.

| Stage | State |
|---|---|
| 1 Foundation | Done: git + `baseline-pre-saas` tag, hardened `.gitignore`, verified data backup, route + pipeline tests |
| 2 Database | SQL prepared in `supabase/migrations/`, **not applied** |
| 3 Auth | Not started |
| 4 Data migration | Plan below, not started |
| 5 Background jobs | Queue, claim function (fair between customers) and worker built (`20261128000000`, `lib/worker.ts`); migration **not applied** to Supabase; Netlify background worker + 5-min scheduled dispatcher built and tested locally only, not deployed (`docs/netlify.md`) |
| 6 Security | Partly in schema (RLS, private bucket, limits); rest below |
| Billing | Razorpay Subscriptions (test mode first): `lib/billing.ts`, `lib/razorpay.ts`, `/api/billing/*`, `/api/webhooks/razorpay` |

## Access model (enforced in `20261122000000_initial_schema.sql`)

- Every table has `user_id`. RLS lets a signed-in user **read** only their own rows and their own storage folder (`documents/<user_id>/...`).
- Browser roles cannot write anything except their profile display name. Writes go through route handlers that (1) read the user from the Supabase session server-side, (2) check ownership, (3) write with the service-role key. The service-role key lives only in server env vars, never in a `NEXT_PUBLIC_*` variable or client component.
- Child rows reference `(parent_id, user_id)`, so a row can never be attached to another user's document.
- `billing_events` has no policies at all: service role only.
- Supabase grants new tables to `anon`/`authenticated` by default. **Every future migration must enable RLS and repeat the revoke** for its tables.

## Stage 4: migrating `data/db.json`

Existing documents have no owner. Stage 3 must create the owner account first.

1. `npm run backup` (copies `data/` to `backups/`, SHA-256 verified). Local data is never modified or deleted.
2. Migration script, **dry run by default**: reads `db.json`, uploads each PDF to `documents/<owner_id>/<doc_id>.pdf`, inserts `documents`, `invoices`, `invoice_line_items` keeping the **existing UUIDs**. Re-running is safe: `on conflict (id) do nothing` plus a storage existence check.
3. `exports` entries become `audit_logs` rows (`action = 'export.created'`, doc ids in metadata).
4. Validation: row counts per table match, the SHA-256 of every uploaded object matches the local file, and totals summed per document match.
5. Rollback: the script writes the list of ids it inserted. Rollback deletes exactly those rows (child rows cascade) and objects. The local `data/` stays the source of truth until you sign off.

## Stage 5: durable processing

> Built in Phase B (`20261128000000_durable_extraction_jobs.sql`, `lib/jobs.ts`, `lib/worker.ts`, `app/internal/worker/route.ts`). Where this plan and the code differ, the code and that migration's header win: lease 150 s renewed every 30 s (not `timeout_seconds`), retry delay 60 s × 2^(attempt−1), and completion = `complete_extraction_job` (result + job, one transaction; usage records are not written yet). The worker trigger is `POST /internal/worker` with `EXTRACTION_WORKER_SECRET`; no scheduler or hosting runtime has been chosen or tested yet.

Durable Postgres queue: no extra vendor, and it stays inside the same RLS/backup boundary.

- Upload request: validate → store the PDF → insert `documents` + one `extraction_jobs` row → return. Nothing long-running happens in the request, and `after()` is no longer used.
- Worker: a route handler (for example `/api/worker/invoice`, plus a separate one for bank statements) protected by a shared secret. Each run loops `claim_extraction_job(worker_id, kind)` until it is empty or near its time budget.
- Trigger: a scheduler calls the worker every minute. Options: Vercel Cron (per-minute schedules need a paid plan; Hobby runs once a day) or Supabase `pg_cron` + `pg_net`. The upload route can also call the worker right away so jobs start fast. The scheduler is the safety net.
- Lease: 150 s, renewed every 30 s while a job runs (`timeout_seconds` is no longer used). If a worker dies, the lease expires and the next claim picks the job up again. Once a job is out of attempts it is marked failed, and so is its document. One extraction can take up to 384 s by the code's own limits (3 Gemini attempts of up to 120 s + 24 s backoff; not a measured figure), so the lease is renewed rather than sized for it.
- Capacity and fairness: at most 10 jobs hold a live lease at once, across all customers. The next job goes to the customer with the fewest live leases, then to the one claimed least recently (`extraction_jobs.last_claimed_at`, set on every claim including retries and crash recoveries; a never-served customer goes first), then by oldest due job; within a customer it stays first in, first out. A customer alone can use every slot; someone arriving later is served as soon as one frees. If the chosen job's document is locked by another transaction, the claim moves on to another customer instead of waiting. Claims are serialized by a transaction advisory lock and use `clock_timestamp()` read after it, so the order of `last_claimed_at` follows the order of claims. This is a policy inside the claim function, not a scheduler: nothing here calls the worker.
- Fairness limits: a customer who arrives while every slot is busy waits for one slot to free, not for another customer's whole batch; how long that takes depends on the running jobs (up to the extraction limit above, not a measured figure). Deleting a customer's documents deletes their jobs and so their claim history. The candidate query reads the customer list from the queued rows, so its cost grows with the queued backlog, not with finished jobs; revisit if the backlog reaches the hundreds of thousands.
- Retry only transient errors (429, 5xx, connection) with backoff: `run_after = now() + 30s × 2^attempts`. Refusals, corrupt PDFs and 401 errors fail immediately.
- Idempotency: one live job per document (unique partial index). Usage is written once per job (`usage_records.job_id` unique). Results are written by replacing the document's invoice rows.
- Cost tracking: add `response.usage` tokens and computed cost to the job on **every** attempt, including failed ones.
- Completion should be one transaction (results + document status + usage). supabase-js has no client transactions, so this becomes a `complete_invoice_job(...)` SQL function in Stage 5.
- Confirm your Vercel plan's function `maxDuration` is at least the job timeout.

## Stage 6: security checklist

| Item | Where |
|---|---|
| File type | Already: magic bytes plus a real PDF parse (`inspectPdf`), not the client MIME type. Bucket also allows only `application/pdf` |
| Size/pages/files | Already: `MAX_UPLOAD_MB`, `MAX_PAGES`, `MAX_FILES_PER_UPLOAD`. Bucket limit 20 MB; with `DATA_STORE=supabase` the effective `MAX_UPLOAD_MB` is capped at 20 (`uploadLimitMb` in `lib/extract.ts`) |
| Upload body size (**open, separate task**) | `proxy.ts` matches `/api/:path*`, so Next buffers the multipart body with the default `proxyClientMaxBodySize` of 10 MB and truncates anything larger. The route also buffers the whole request (`formData()`), up to 50 files are allowed per request, and Vercel Function request bodies are capped well below 20 MB. So the 20 MB per-file limit is not reachable in production today. The fix is direct browser-to-Storage signed uploads (a later phase), not raising limits |
| Private storage | Bucket `public = false`. Downloads via **server-created signed URLs** (short TTL, about 60 s) after an ownership check |
| Encryption | Supabase encrypts Postgres and Storage at rest. TLS everywhere in transit. Nothing to build |
| Auto deletion | `documents.expires_at` (retention per plan, **you choose the period**). A scheduled sweep deletes expired objects and sets `file_deleted_at`, while extracted data stays |
| Rate limiting | Per-user limits on upload/export/worker routes. Vercel Firewall rules or a Postgres counter; decide in Stage 6 |
| Safe logging | Already: the pipeline logs error messages only. Rule: never log invoice/statement fields, file contents or full API responses. `audit_logs.metadata` holds ids and counts only |
| Bank data | `bank_statements.account_number_masked` only; full account numbers are never stored |

Pre-existing nit: `friendly()` in `lib/pipeline.ts` falls back to the raw error message, so a missing file shows the server's file path to the user. Fix it when the pipeline moves to the worker.

## Billing: Razorpay Subscriptions (built)

Built as below. Plans: `scripts/razorpay-plans.mjs` → `lib/razorpay-plans.json` (one Razorpay plan per priceKey, tagged
`notes.app = invoicepdf` because the Razorpay account is shared). Page limits: the plan's `monthly_page_limit`, or
`FREE_MONTHLY_PAGES` without one, passed to the existing database limit (UTC calendar month, not the billing period).
Plan changes keep the subscription's region and currency. An upgrade (or adding the bank add-on) opens checkout for a new
subscription whose `notes.upgrade_of` names the old one (`upgradeOffer`): the difference for the days left is an upfront add-on, and
`start_at` is the old renewal date. Once that is paid (`authenticated`), the webhook cancels the old one and the new plan runs the rest
of its period. It stays `authenticated` until the first renewal. This works for every payment method, where Razorpay's own plan change
doesn't (Indian cards, UPI Autopay, eMandate). No upgrade in the last 36 hours before a renewal (Razorpay may already be collecting it).
If a replaced plan is charged anyway, or an upgrade is paid twice, the webhook refunds it. Downgrades and interval switches are booked
for the renewal where Razorpay allows it (`canSwitch`); otherwise cancel and choose again. Expired documents are kept for the
current plan's period before the sweep deletes them.

1. Server creates a Razorpay subscription for a plan → returns `subscription_id` → browser opens Razorpay Checkout.
2. The browser's success callback grants **nothing**. It only shows "activating…" and may ask the server to re-fetch the subscription from Razorpay's API (server to server).
3. Entitlements change only in the webhook handler (and the re-check in step 7, which runs the same code):
   - verify `X-Razorpay-Signature` = HMAC-SHA256 of the **raw** body with the webhook secret (constant-time compare);
   - insert into `billing_events` keyed by the `x-razorpay-event-id` header (duplicate = already handled, return 200);
   - apply to `subscriptions` only if the event is newer than `last_event_at` (webhooks can arrive out of order).
4. Events to handle: `subscription.authenticated`, `.activated`, `.charged` (renewal: move the period forward), `.pending` (payment failing, retrying), `.halted` (retries exhausted: revoke), `.cancelled`, `.completed`, `.paused`, `.resumed`, `.updated`.
   Paying twice: subscribe checks the earlier unpaid checkout with Razorpay first (refuses if paid, opens it again for the same plan, else cancels it). If a second subscription is still authorised or charged while another is live, the webhook cancels it, refunds the charge and alerts. A plan given by an admin is not a second plan: checkout is open to its holder, and the webhook ends it once the new plan is paid.
5. Entitlement check (server-side, before enqueueing a job): a live subscription with `current_period_end > now()` (plus 3 days while a renewal is being collected), and `sum(usage_records.pages)` for the current period plus this upload's pages ≤ `monthly_page_limit`.
6. Decide later: the free tier, the grace policy while `pending`, and which payment methods (UPI Autopay / cards / eMandate) your Razorpay account supports for subscriptions.
7. Missed webhooks: every 5 minutes the dispatcher runs `lib/payment-recheck.ts`. It asks Razorpay about subscriptions still
   `created` or `authenticated` (5 minutes to 7 days old, at most 40 per run) and lists paid top-up orders of the last 3 days
   that added no pages, applies both through `applyEvent` (the webhook's own code) and sends an alert when it fixed one.
   It also asks about plans whose period ended over an hour ago with no word of the renewal.
   Event ids are fixed (`recheck:…`), so repeating it changes nothing. A recovered top-up counts for the month it is recovered in.

### Regional pricing (Stage 5: display only)

- `lib/pricing.ts` is the single source of truth for plans, page limits (proposed), features, country tiers, USD tier prices and local-currency prices (INR for India, GBP for the UK). It has no payment-provider code.
- Each distinct price has a stable `priceKey`, e.g. `pro-t4-usd-month` or `pro-in-inr-month` (4 plans × (4 tiers + 2 local) = 24 keys, doubled by the bank add-on variants). At checkout, the server maps `priceKey` to a Razorpay `plan_id` from a server-side table, one Razorpay plan per key.
- Display country is resolved automatically on the server by `lib/region.ts`, and pages get it only through `getDisplayPricing()` (`lib/display-pricing.ts`), so the landing page, `/pricing` and `/app/billing` always agree. Order: `x-vercel-ip-country`, then `cf-ipcountry` (`XX` = unknown, skip; `T1` = Tor, standard pricing), then the Accept-Language region only when no IP country exists, then standard international (Tier 1) pricing. Visitors cannot choose a country: no picker, URL parameter, cookie or client-side detection, and nothing is persisted.
- Checkout (not built) must not reuse the display result. The client sends only the plan it wants (validated against `PLAN_IDS`). The server resolves and verifies the billing country itself. IP alone is not proof: combine it with the billing address and the payment method's issuing country, and decide how to handle mismatches. It then calls `regionalPricing(verifiedCountry)` and maps the `priceKey` to the provider's plan ID from a server-side table. Never accept a country, tier, price, `priceKey` or provider plan ID from the browser.
- Usage shown on `/app/billing` is pages in documents uploaded this calendar month, from the local store. Limits are not enforced.

## Credentials to obtain (not needed until Stage 3)

Exact env var names are fixed when code first reads them, then added to `.env.example`.

- Supabase: project URL, publishable (anon) key, secret (service-role) key, database password (for `supabase db push`). Server-only: secret key and DB password.
- Razorpay (test mode first): key id, key secret, webhook secret. Server-only: key secret and webhook secret.
- Worker/cron shared secret (you generate it).
- Existing: `ANTHROPIC_API_KEY`.

Set them in `.env.local` locally and in Vercel project env vars. Never commit them.

## Bank statements (built, paid add-on), then reconciliation (not built)

Built (`20261210000000_bank_statements.sql`, `lib/statement.ts`, `extractStatement`, `/api/statements`, `/app/statements`):
a statement is a `documents` row of kind `bank_statement` with its data in `documents.statement` (jsonb), sharing the
PDF storage, retention, job queue, lease fencing and monthly pages with invoices. The text-layer reader runs first and is
kept only when the balance chain reconciles; otherwise the AI reads it. Only the account number's last 4 digits are
stored. Sold as plan variants (`pro-bank-t1-usd-month` price keys), so one subscription carries plan and add-on.
The `bank_statements` / `bank_transactions` tables stay unused. The rest of this section is still a proposal.

Plan features (`20261209000000_plan_features.sql`): client folders, saved export templates, Business team members
(resolved in `lib/owner.ts`: a member works as the owner's user_id), Tally/Zoho/QuickBooks/Xero exports
(`lib/export-formats.ts`), GSTIN/VAT/HSN checks (`lib/tax-ids.ts`) and per-plan retention (`PERKS` in `lib/pricing.ts`).

### What the current pipeline already gives us
- `inspectPdf` + `lib/quality.ts` (page count, text layer, scan/handwriting quality gate, hold-before-extract) is
  document-type agnostic and is reused as is.
- `processDocument` (claim → extract → validate → `needs_review`/`ready`), the review record and corrections
  (`lib/review.ts`: `diffInvoices`, never overwrite corrections), export pre-checks and the Excel/CSV writers are
  generic patterns; only the record shape is invoice-specific.
- Extractor selection (`activeExtractor`: claude / gemini / heuristic) and the zod-schema → JSON-schema trick in
  `withGemini` work for any schema.

### Recommended shape
1. **Add a `kind` to `Doc`**: `"invoice" | "bank_statement"`, defaulting to `"invoice"` when absent so every
   stored document keeps working without a migration. Chosen by the user at upload (a separate upload mode),
   not guessed by AI: a wrong guess silently produces the wrong record type.
2. **Keep records distinct**: `doc.invoice` stays as is; add `doc.statement: Statement | null`.
   `Statement = { bankName, accountName, accountNumberLast4, currency, periodStart, periodEnd, openingBalance,
   closingBalance, transactions: Txn[], uncertainFields }` and
   `Txn = { date, description, reference, debit, credit, balance, sourcePage }`. Store only the last 4 digits of
   the account number.
3. **Per-kind modules, same pipeline**: `extractStatement(buf)` next to `extractInvoice`, with its own prompt
   and schema; `validateStatement` next to `validateInvoice`. `processDocument` switches on `doc.kind`.
4. **Deterministic first**: digital statements are mostly tables. Try a heuristic row parser on the text layer
   (date + description + amount + running balance columns) and accept it only when the running balance
   reconciles row by row. Fall back to AI only for scans or when the balance check fails. The balance chain
   (`opening + credits − debits = closing`, and each row's balance) is the statement equivalent of the invoice
   arithmetic checks and is a far stronger correctness signal.
5. **Review UI**: a transaction table editor reusing the line-item editor pattern; issues use the same
   `Issue { field: "transactions.12.debit", kind, page }` shape so the existing issue list and PDF jump work.
6. **Exports**: a separate "Transactions" sheet/CSV. Don't mix transactions into invoice line-item rows.

### Before reconciliation is possible
1. Bank statement extraction with balance-chain validation (above), reviewed by a person.
2. A **client/entity boundary**: reconciliation only makes sense within one client's books. Today all documents
   share one workspace; this needs the Stage 3+ accounts/workspaces work, not a new hack.
3. Invoice **direction** (payable vs receivable) relative to that client, so a debit matches a supplier invoice
   and a credit matches a sales invoice.
4. A persisted **match record**, separate from both documents:
   `Match = { id, invoiceDocId, statementDocId, txnIndex, amount, status: "suggested" | "confirmed" | "rejected", by, at }`.
   Several matches per invoice give partial payments; transactions with no confirmed match are "unmatched".
5. A deterministic matcher first (amount within a cent, date window after invoice date, invoice number or
   supplier name in the transaction description), producing *suggestions* only. A person confirms each match;
   nothing is auto-confirmed.

### Duplicate detection: current state and next step
Today (`validateInvoice`): same supplier + invoice number + total → "Duplicate" (error, so the export
pre-check warns about it unless the invoice was marked reviewed); same supplier + number with a different total, or same supplier + date + total with a different
number → "Possible duplicate" (warning). Supplier names and numbers are compared ignoring case, spacing and
punctuation. At upload, same file name + size is flagged before upload. Nothing is ever deleted or rejected.
Next step, cheap and worth it: store a SHA-256 of the PDF at upload and flag byte-identical files *before*
extraction, which also saves an AI call on re-uploads with a new file name.

### Web Reports (separate product)
Keep it out of this app's navigation and pipeline. If it ships, the only things worth sharing are the account
system and the Excel/CSV writer conventions, once accounts exist.

## Top-ups, carry-over and the API

Built (`20261211000000_topups_api_keys.sql`):
- Monthly allowance = plan pages + last month's unused plan pages (only when the plan existed before this month) +
  this month's top-ups (`pageAllowance` in `lib/billing.ts`). Free documents are kept 3 days.
- Top-ups: `/api/billing/topup` creates a one-off Razorpay order (100 pages per pack, price per region in
  `lib/pricing.ts`); the signed `order.paid` webhook writes one `page_topups` row per order (duplicates ignored). Enable
  the `order.paid` event on the Razorpay webhook.
- API: the API plan ($199, 2,000 pages) and Business include it. Keys (`api_keys`, SHA-256 hash only) are made in
  Settings. A request with `Authorization: Bearer ipk_…` acts as the key's owner (`workspace()` in `lib/owner.ts`); the
  proxy lets keys reach only `/api/documents`, `/api/statements`, `/api/uploads` and `/api/export`. Request limits: see the last section.
  Netlify refuses request bodies over about 6 MB, so `POST /api/documents` takes about 4 MB. Bigger PDFs use the browser's own
  flow with a key: `POST /api/uploads`, `PUT` the file to the `uploadUrl` it returns, then `POST /api/uploads/<intentId>/finalize`.
  Plan, page, pending and storage limits are the same code for both.

## Photos, supplier accounts, webhooks, email and direct sending

Built (`20261224000000_integrations.sql`; its five tables are server-only):
- Photos: `lib/photo.ts` turns a JPG/PNG into a one-page PDF, in the browser before a direct upload and in `lib/ingest.ts`
  for API and email uploads. Everything after that sees a scanned PDF. HEIC, interlaced PNG and CMYK JPG are refused.
- Supplier accounts: one account/ledger per supplier per workspace (key: `dupKey`), used by the accounting exports, the
  `account` template field and direct sending.
- Webhooks (API, Business): `lib/webhooks.ts` posts `invoice.extracted` (from the worker) and `invoice.reviewed`, signed with
  HMAC-SHA256. Two tries, then dropped. Addresses are checked at connection time, so none can reach a private network.
- Email in (Pro, Business): Postmark posts to `/api/webhooks/email`. Off until `INBOUND_EMAIL_DOMAIN` and
  `INBOUND_EMAIL_SECRET` are set. Netlify's 6 MB request limit means about 4 MB of attachments per email.
- Xero and QuickBooks (Pro, Business): `lib/accounting.ts`. Off until the keys in `.env.example` are set. Only reviewed invoices;
  `accounting_sends` plus a lookup by supplier and number stops double entry. Xero gets drafts. QuickBooks gets live bills,
  for US companies in USD only (other countries need a tax code per line). One company per provider per workspace.
- Tally runs on the customer's computer, which this server can't reach, so the browser posts the Tally XML to
  `localhost:9000`. The reply can't be read, so the customer checks the Day Book.

## Consent, request limits and security headers

Storage and AI limits per account (`20261226000000_abuse_limits.sql`; without it uploads still work but nothing is capped):
- Files stored this month plus open upload links: 10 MB per page of the monthly allowance (`storageFull` in `lib/uploads.ts`).
- Pages sent for reading per UTC day: 3x the monthly allowance, whatever the result (`QD001` in `enqueue_extraction_job`),
  because failed and deleted files record no usage.

Built (`20261225000000_consent_rate_limits.sql`; apply it before or with this code, or team members lose their team and
nothing is counted):
- Terms: `/accept-terms` records version and time on `profiles` (`lib/terms.ts`). `/app` sends people there until they have
  accepted `BRAND.legal.updated`, so changing that date asks everyone again. A database error lets people in.
- Team invitations: nothing is shared until the invited person accepts (`team_members.accepted_at`). Members can leave.
- Limits: `lib/rate-limit.ts`, called by `proxy.ts` for every `/api` request except webhooks. Per minute: 300 per user, 30 on
  billing, team, keys, webhooks, accounting, exports; 600 per IP address (keyed hash) for API keys. Open on failure.
- `proxy.ts` runs on every page and sets a nonce-based Content-Security-Policy (`lib/csp.ts`), so every page renders per
  request. A new outside script, image or API host must be added there or the browser blocks it.
- `/api/account/export`: everything stored about the signed-in person, as JSON.

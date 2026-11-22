# SaaS architecture plan

Status as of Stage 1. Stack: Vercel · Supabase (Postgres, Auth, private Storage) · Razorpay · Next.js 16 App Router · Anthropic.

| Stage | State |
|---|---|
| 1 Foundation | Done: git + `baseline-pre-saas` tag, hardened `.gitignore`, verified data backup, route + pipeline tests |
| 2 Database | SQL prepared in `supabase/migrations/`, **not applied** |
| 3 Auth | Not started |
| 4 Data migration | Plan below, not started |
| 5 Background jobs | Queue table + claim function prepared; worker not built |
| 6 Security | Partly in schema (RLS, private bucket, limits); rest below |
| Billing | Schema only. No Razorpay code, no live payments |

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

Durable Postgres queue: no extra vendor, and it stays inside the same RLS/backup boundary.

- Upload request: validate → store the PDF → insert `documents` + one `extraction_jobs` row → return. Nothing long-running happens in the request, and `after()` is no longer used.
- Worker: a route handler (for example `/api/worker/invoice`, plus a separate one for bank statements) protected by a shared secret. Each run loops `claim_extraction_job(worker_id, kind)` until it is empty or near its time budget.
- Trigger: a scheduler calls the worker every minute. Options: Vercel Cron (per-minute schedules need a paid plan; Hobby runs once a day) or Supabase `pg_cron` + `pg_net`. The upload route can also call the worker right away so jobs start fast. The scheduler is the safety net.
- Lease = `timeout_seconds` (default 300). If a worker dies, the lease expires and the next claim picks the job up again. Once a job is out of attempts it is marked failed, and so is its document.
- Retry only transient errors (429, 5xx, connection) with backoff: `run_after = now() + 30s × 2^attempts`. Refusals, corrupt PDFs and 401 errors fail immediately.
- Idempotency: one live job per document (unique partial index). Usage is written once per job (`usage_records.job_id` unique). Results are written by replacing the document's invoice rows.
- Cost tracking: add `response.usage` tokens and computed cost to the job on **every** attempt, including failed ones.
- Completion should be one transaction (results + document status + usage). supabase-js has no client transactions, so this becomes a `complete_invoice_job(...)` SQL function in Stage 5.
- Confirm your Vercel plan's function `maxDuration` is at least the job timeout.

## Stage 6: security checklist

| Item | Where |
|---|---|
| File type | Already: magic bytes plus a real PDF parse (`inspectPdf`), not the client MIME type. Bucket also allows only `application/pdf` |
| Size/pages/files | Already: `MAX_UPLOAD_MB`, `MAX_PAGES`, `MAX_FILES_PER_UPLOAD`. Bucket limit 20 MB |
| Private storage | Bucket `public = false`. Downloads via **server-created signed URLs** (short TTL, about 60 s) after an ownership check |
| Encryption | Supabase encrypts Postgres and Storage at rest. TLS everywhere in transit. Nothing to build |
| Auto deletion | `documents.expires_at` (retention per plan, **you choose the period**). A scheduled sweep deletes expired objects and sets `file_deleted_at`, while extracted data stays |
| Rate limiting | Per-user limits on upload/export/worker routes. Vercel Firewall rules or a Postgres counter; decide in Stage 6 |
| Safe logging | Already: the pipeline logs error messages only. Rule: never log invoice/statement fields, file contents or full API responses. `audit_logs.metadata` holds ids and counts only |
| Bank data | `bank_statements.account_number_masked` only; full account numbers are never stored |

Pre-existing nit: `friendly()` in `lib/pipeline.ts` falls back to the raw error message, so a missing file shows the server's file path to the user. Fix it when the pipeline moves to the worker.

## Billing: Razorpay Subscriptions (prepared, not built)

1. Server creates a Razorpay subscription for a plan → returns `subscription_id` → browser opens Razorpay Checkout.
2. The browser's success callback grants **nothing**. It only shows "activating…" and may ask the server to re-fetch the subscription from Razorpay's API (server to server).
3. Entitlements change only in the webhook handler:
   - verify `X-Razorpay-Signature` = HMAC-SHA256 of the **raw** body with the webhook secret (constant-time compare);
   - insert into `billing_events` keyed by the `x-razorpay-event-id` header (duplicate = already handled, return 200);
   - apply to `subscriptions` only if the event is newer than `last_event_at` (webhooks can arrive out of order).
4. Events to handle: `subscription.authenticated`, `.activated`, `.charged` (renewal: move the period forward), `.pending` (payment failing, retrying), `.halted` (retries exhausted: revoke), `.cancelled`, `.completed`, `.paused`, `.resumed`, `.updated`.
5. Entitlement check (server-side, before enqueueing a job): a live subscription with `current_period_end > now()`, and `sum(usage_records.pages)` for the current period plus this upload's pages ≤ `monthly_page_limit`.
6. Decide later: the free tier, the grace policy while `pending`, and which payment methods (UPI Autopay / cards / eMandate) your Razorpay account supports for subscriptions.

### Regional pricing (Stage 5: display only)

- `lib/pricing.ts` is the single source of truth for plans, page limits (proposed), features, country tiers, USD tier prices and local-currency prices (INR for India, GBP for the UK). It has no payment-provider code.
- Each distinct price has a stable `priceKey`, e.g. `pro-t4-usd-month` or `pro-in-inr-month` (3 plans × (4 tiers + 2 local) = 18 keys). At checkout, the server maps `priceKey` to a Razorpay `plan_id` from a server-side table, one Razorpay plan per key.
- `lib/region.ts` guesses the country from `?country=`, the host's IP-country header (`x-vercel-ip-country` / `cf-ipcountry`) or the Accept-Language region, **for display only**. At checkout the server must determine the billing country itself (for example from the billing address and the payment method's issuing country, checked against IP), compute the `priceKey` from that, and never accept a price, tier or country sent by the browser.
- Usage shown on `/app/billing` is pages in documents uploaded this calendar month, from the local store. Limits are not enforced.

## Credentials to obtain (not needed until Stage 3)

Exact env var names are fixed when code first reads them, then added to `.env.example`.

- Supabase: project URL, publishable (anon) key, secret (service-role) key, database password (for `supabase db push`). Server-only: secret key and DB password.
- Razorpay (test mode first): key id, key secret, webhook secret. Server-only: key secret and webhook secret.
- Worker/cron shared secret (you generate it).
- Existing: `ANTHROPIC_API_KEY`.

Set them in `.env.local` locally and in Vercel project env vars. Never commit them.

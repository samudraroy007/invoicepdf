# Netlify background extraction (Phase B)

Built and tested locally only. Nothing has been deployed, and the `20261128000000` migration has **not** been applied to any Supabase project.

## Flow

upload / reprocess → `startExtraction` (lib/jobs.ts) → `enqueue_extraction_job` (Postgres, durable) → **only after it succeeds**: up to 10 POSTs to the worker function (3 s timeout; errors are logged and ignored) → Netlify answers 202 → `netlify/worker.ts` → `runWorker` (lib/worker.ts, unchanged) → `claim_extraction_job` (cap of 10, fair scheduling, under its own lock) → `extractAndSave` → `complete_extraction_job` → review/export as before.

| Piece | Source | Netlify entry | What it does |
|---|---|---|---|
| Worker | `netlify/worker.ts` | `netlify/functions/extraction-worker.mjs` (`background: true`, path `/worker/extraction`) | Checks auth, then config, then runs jobs until the budget is used up or the queue is empty. Chains at most one more run. |
| Dispatcher | `netlify/dispatch.ts` | `netlify/functions/extraction-dispatch.mjs` (`schedule: "*/5 * * * *"`, UTC) | Counts live leases and due jobs (each capped at 2) and starts `min(due, 2 − active)` runs. It never claims or extracts anything. |
| Shared | `lib/dispatch.ts`, `queueStats` in `lib/queue.ts` | | Auth check, worker URL, bounded trigger, the slots formula |

## Budget

The invocation limit is 15 min. 1 min is kept back for the cold start, the last job's final RPCs and the chain request, so `runWorker` gets 14 min minus the time already spent. `runWorker` claims a job only while the remaining budget still fits a whole `MAX_JOB_MS` (10 min). So the first job always starts, and a second one starts only if the first took 4 min or less. `MAX_JOB_MS` stops the lease heartbeat. The local lease deadline (below) then cancels the extraction before the lease runs out. By the code's own limits, one extraction takes at most about 6.4 min plus parsing.

## Lease loss during a provider call

The gap: a worker learned it had lost its lease only when a renewal *succeeded* and returned false. If renewals kept failing (database unreachable from that worker, a stalled heartbeat), or after `MAX_JOB_MS` stopped them, the worker went on waiting on the AI provider (up to 120 s per attempt, and it could start further attempts) after its 150 s lease expired. Meanwhile another worker could reclaim the job and call the provider again. The fenced `complete_extraction_job` always rejected the stale result, so no data was wrong, but provider calls were duplicated and more than two could be in flight at once.

The fix is local to `lib/worker.ts`, with no migration and the lease length unchanged. Each worker keeps a deadline at 80% of its lease (120 s), timed from when the claim or last successful renewal was **sent**, on its own monotonic clock. The database starts the lease after that moment, so the deadline always falls before `locked_until`. When the deadline passes, the worker aborts its own extraction: the in-flight provider fetch is aborted, no retry or fallback starts, and the run reports `lease_lost` without writing anything. Normal renewals every 30 s keep moving the deadline, so three missed heartbeats in a row are tolerated. Recovery time for a crashed worker is still 150 s.

What remains:
- An aborted request may still be processed, and billed, on the provider's side. The cap of ten leases limits concurrent requests **in flight from our workers**, not provider-side work. For up to one provider timeout after an abort, the provider can still be working on a request we have abandoned.
- The deadline assumes the worker's clock and the database's clock run at the same rate over two minutes, and that the event loop is not blocked for the 30 s safety margin.
- Tested on PGlite with a stubbed Gemini fetch (`tests/worker.test.ts`, "lease loss during an in-flight provider call"). Real Postgres and a real provider were not used.

## Auth and self-chaining

- `Authorization: Bearer <EXTRACTION_WORKER_SECRET>` is checked first: SHA-256 digests compared with `timingSafeEqual`, and a secret under 32 characters never authorizes. A rejected call gets an empty 401 with no config read, no module load and no database call. (Background functions answer every caller 202 anyway, so the 401 shows only in logs and tests.)
- The worker URL is `NEXT_PUBLIC_SITE_URL` origin + `/worker/extraction`, never the request's Host or URL. Netlify's runtime `URL` variable is not used because on a branch deploy it points at the production site. `redirect: "error"` stops the secret from following a redirect.
- The function is `method: "POST"` only, and with a custom `path` Netlify does not serve it at `/.netlify/functions/extraction-worker` (per Netlify's routing docs). The dispatcher has `schedule` and no `path`, and Netlify gives scheduled functions no URL. `tests/netlify-functions.test.ts` checks both `config` literals and that no other function file exists.
- A run chains only if it claimed at least one job, the queue still shows due work and a free slot, and then only one run. Each chain therefore uses up a job or an attempt, so it can't loop forever. All job outcomes are in the database before the chain is tried, so a failed chain changes nothing. The dispatcher covers it within 5 minutes.

## Public URL abuse (residual risk)

The worker URL is public. A rejected call is cheap (milliseconds, nothing loaded), but it may still be a function invocation. On credit-based plans compute is billed in GB-hours. Application auth runs inside the function, so it cannot stop an invocation from starting.

The rate limit is not authentication. The bearer secret is still checked first, before any configuration read, module load or database call. `extraction-worker.mjs` sets a code-based `rateLimit` of 30 requests per 60 s with `aggregateBy: ["ip", "domain"]`, which Netlify calls "per domain and IP address". That is the only aggregation on Free/Personal/Pro. Free allows 2 code-based rules per project, and this is the only one. Over-limit requests get Netlify's 429.

- **Per client IP only.** It sets no global cap, and an attacker who rotates IPs gets around it (per-domain aggregation is Enterprise with High-Performance Edge only). Netlify also enforces it up to 10 s late.
- **Legitimate callers.** All of them are our own functions: the upload trigger (at most 10 per upload), the self-chain (at most 1 per run) and the dispatcher (at most 10 per 5 min). A burst of uploads from one function egress IP could go over 30/min. Those extra starts would find all lease slots full anyway. A 429 counts as "not started" in `triggerWorkers`, the upload still succeeds, the job stays durable, and the next dispatch starts it within 5 minutes.
- **Unverified:** that the rule is honoured on a *background* function (the docs list functions generally and don't mention background mode), and whether a 429-blocked request counts as an invocation, bandwidth or credits (the docs don't say). Check the deploy log's post-processing stage for the rule and the usage page after a test.

## Retries (background functions)

Netlify's docs say: "If function invocation returns an error, a retry happens after one minute", then once more two minutes later. They don't say whether a returned non-2xx `Response` counts as an error, or only a thrown exception. So the handler:

- **returns** (never throws) for an empty queue (200), an unauthorized or non-POST call (401), invalid configuration or a module-load / non-transient failure (500), and a failed self-chain (200; every job outcome is already recorded, so a completed job stays completed);
- **throws** only when the run fails with a temporary database error (`RepoError` `unavailable`/`conflict`, i.e. the claim failed). Nothing was leased (or a held lease just expires), so a retry simply claims again. The thrown message holds only the error code.

Job-level failures (provider 429/5xx, bad PDFs) are recorded by `fail_extraction_job` with its own backoff and `max_attempts`, and never reach the platform as errors. If returned 500s turn out to trigger retries too, each costs at most two extra cheap invocations that hit the same early exit; there is no loop. **Unverified on the platform:** that a thrown error is retried and a returned 500 is not. The tests check only what the handler throws or returns.

## Packaging: private local files

A local `netlify build` from this working directory once packaged `data/db.json`, `data/uploads/*`, `backups/*` and `.env.local` into the function ZIPs. There are three causes, each with its own guard:

- **Next.js server handler: `.env*`.** `@netlify/plugin-nextjs` (5.16.9, `copyHandlerDependencies`) always copies `.env`, `.env.production`, `.env.local` and `.env.production.local` into the handler. It globs each `included_files` pattern on its own, so a `!` pattern there cannot stop this. **Only a clean build directory prevents it.** `scripts/check-build-context.mjs` runs first in the `[build]` command and fails the build if `data/`, `backups/` or any `.env*` other than `.env.example` exists.
- **Next.js server handler: `data/`, `backups/`.** The handler is built from Next's standalone trace, and Next's tracer follows `path.join(process.cwd(), "data")` in `lib/db.ts` / `lib/repo/json.ts`. `outputFileTracingExcludes` in `next.config.ts` removes `data/**`, `backups/**` and `**/.env*` from every route's trace.
- **Worker / dispatcher.** Netlify's own tracer follows the same path in the pre-bundled worker. `[functions] included_files` excludes `data/**`, `backups/**`, `.env*` and `**/.env*`.

**Deploy only from Git**, so Netlify builds from a fresh clone. A CLI deploy from this working directory is not safe just because the files are gitignored, and the build guard will refuse it. To inspect a build locally, copy the non-ignored files elsewhere (`git ls-files -co --exclude-standard`), then run `npm ci && npx netlify-cli build --offline && node scripts/check-netlify-artifacts.mjs`. The last step scans every `.netlify/functions/*.zip` for private paths and secret patterns, and `npm test` does the same whenever such ZIPs exist (`tests/netlify-artifacts.test.ts`).

## Staging test (manual; scheduled functions run only on published production deploys)

1. Use a staging Supabase project with the migration applied (never the production project or the Admin Hub project).
2. Set the variables below on the staging site, plus `AWS_LAMBDA_JS_RUNTIME=nodejs24.x` (UI/CLI only, not `netlify.toml`), then deploy.
3. Worker: upload a synthetic invoice, or `curl -X POST -H "Authorization: Bearer $SECRET" https://<staging>/worker/extraction`, and expect 202. Then watch the function log for `run_finished`.
4. Dispatcher: Functions page → `extraction-dispatch` → **Run now** (works on branch deploys and Deploy Previews). Expect a `dispatched` log line.
5. Check that `/worker/extraction` reaches the function and not the Next.js 404, and that the deploy log lists the rate-limit rule. A local `netlify build --offline` (CLI 27.20.1, no account) produced `.netlify/functions/manifest.json` with these entries:
   - `extraction-worker`: `invocationMode: "background"`, route `/worker/extraction` with methods `["POST"]`, priority 10, and a `rate_limit` traffic rule (30 per 60 s, keys ip + domain).
   - `extraction-dispatch`: `schedule: "*/5 * * * *"` and no routes.
   - The Next.js server handler: `/*` at priority 0.

   That shows the config is read and the worker route outranks the catch-all, at the manifest level. It is **not** proof of live edge routing, rate-limit enforcement or retries. On Windows the same local build then fails in Edge Functions bundling of the Next.js middleware (`Cannot find module './chunks/[turbopack]_runtime.js'`, with a malformed `file:///…/D:/…` path). That step comes after the functions are packaged and looks like a Windows path issue in the Next.js runtime. It is unconfirmed on Netlify's Linux builders, so watch for it in the first staging deploy.

## Environment variables (names only)

| Variable | Next build | Next runtime | Worker fn | Dispatcher fn |
|---|---|---|---|---|
| `DATA_STORE` (= `supabase`) | | ✓ | ✓ | ✓ |
| `NEXT_PUBLIC_SUPABASE_URL` | ✓ (inlined) | ✓ | ✓ | ✓ |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | ✓ (inlined) | ✓ | ✓ (config check) | ✓ (config check) |
| `NEXT_PUBLIC_SITE_URL` | ✓ (inlined) | ✓ (trigger URL) | ✓ (chain URL) | ✓ (trigger URL) |
| `SUPABASE_SERVICE_ROLE_KEY` | | ✓ | ✓ | ✓ |
| `EXTRACTION_WORKER_SECRET` | | ✓ | ✓ | ✓ |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` | | ✓ | | ✓ (missed-payment re-check; skipped when unset) |
| `GEMINI_API_KEY`, `GEMINI_MODEL` | | | ✓ | |
| `OPENROUTER_API_KEY`, `OPENROUTER_MODEL` | | | ✓ (production refuses `:free` models) | |
| `EXTRACTOR`, `MAX_PAGES`, `MAX_UPLOAD_MB`, `MAX_FILES_PER_UPLOAD` | | ✓ | ✓ | |
| `AWS_LAMBDA_JS_RUNTIME` (= `nodejs24.x`) | | | Netlify setting | Netlify setting |

Functions see only variables whose scope includes **Functions**: on Free every variable has all scopes, and `netlify.toml` variables are never visible to functions. The function bundles fix `NODE_ENV=production` at bundle time and inline nothing else; `tests/netlify-bundle.test.ts` checks this.

## Request size limit

Netlify (and Vercel) accept only a few MB per request to a function, so the app never sends a large file to one: invoice and bank statement PDFs go from the browser straight to Supabase Storage (`/api/uploads`), and the spreadsheet cleaner runs entirely in the browser. The multipart upload APIs are for the local JSON store and small files.

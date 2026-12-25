# Task: finish the pre-launch improvements in InvoicePDF

Read `AGENTS.md` first. This is Next.js 16: check `node_modules/next/dist/docs/` before writing code. Hosted on **Netlify** (`netlify.toml`, `docs/netlify.md`), database and storage on Supabase, payments on Razorpay.

## Rules
- Work on branch `launch-fixes`. It has a lot of uncommitted work: **before changing anything, ask me to let you commit it.** Never discard it.
- One phase at a time, one local commit per phase. **Don't push or deploy** (Netlify limits). Don't run SQL on my live database.
- After each phase: `npm test`, `npx tsc --noEmit`, `npm run lint`, `npm run build`, all passing.
- Never call a real AI, payment or email service from tests. Never print or commit keys.
- Smallest change that works. No new dependency unless you say why. New SQL goes in a new migration file, added to `supabase/check_migrations.sql`.
- Explain to me in short, simple words. Anything I must do myself goes at the end as numbered click-by-click steps.

Already done, don't redo: photo shrinking, 50 MB free cap, no "keep longer" for free users, 10 workers, and cancel + refund for a customer who pays twice.

## Phase 1: don't lose payments
- If Razorpay's webhook never arrives, a customer pays and gets nothing. Add a re-check: for subscriptions still `created` after a few minutes, ask Razorpay their status and apply it through the same code the webhook uses. Run it from the existing 5-minute dispatcher (`netlify/dispatch.ts`) and alert when it had to fix one. Same for paid top-up orders that added no pages. Applying twice must be harmless.

## Phase 2: automatic tests on GitHub
- A GitHub Actions workflow running tests, type check, lint and build on every push and pull request, with no secrets.
- `tests/pg/*.pg.ts` need real Postgres: run them there with a Postgres service. `tests/pg/phaseb.pg.ts` currently migrates only up to before `20261227000000_ten_workers.sql`; add coverage for the 10-slot claim too.

## Phase 3: accuracy checker (most important for the business)
- A script that reads a local folder of real bills plus a hand-written expected JSON for each, runs the app's own extraction, and prints the score per field (supplier, number, date, total, tax, GSTIN, line items) and per file.
- The folder is git-ignored. Show me an estimated cost and ask before any run that uses a paid AI key.

## Phase 4: try without signing up (must cost zero AI credits)
- On the home page, a "See an example" demo using **only a fixed sample** (`samples/sample-invoice.pdf`) with its result saved in the code. Show the review table and an Excel download built from that saved data.
- **No upload box, no AI call, no API route that accepts a visitor's file.** Add a test that proves the demo never imports or calls the extractor.

## Phase 5: large uploads by API and email
- Netlify refuses request bodies over about 6 MB, so API and email-in only handle about 4 MB, not 20 MB.
- API: offer the existing direct-to-Storage upload flow (`/api/uploads`, then finalize) to API keys, with the same plan, quota and storage checks, and document it.
- Email: first tell me the options and cost. Don't build until I choose. Until then, say the 4 MB limit clearly where the feature is described.

## Phase 6: document list speed
- `/app/documents` and the dashboard load a customer's whole history on every view and every auto-refresh. Page, filter, sort and search in the database instead, keeping the same behaviour for both data stores. Check exports still include everything.

## Phase 7: simple counts
- In `admin-hub/`, show sign-ups, first upload, first export, and paid customers per week, from data already stored. No tracking cookies or third-party analytics (the privacy page promises none).

## Phase 8: needs things from me, ask first
These need a domain and an email sender. Ask which provider I set up before writing code.
- Email sign-up and login (today Google only).
- A "your files delete tomorrow" email, with an opt-out. Update the privacy page.

## At the end
List what you did, what you skipped and why, what you could not test, and my manual steps.

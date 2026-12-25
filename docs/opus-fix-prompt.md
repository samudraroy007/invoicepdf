# Task: fix billing and login issues in InvoicePDF

Read `AGENTS.md` first. This is Next.js 16, so check `node_modules/next/dist/docs/` before touching `proxy.ts` or route handlers. The site is hosted on **Netlify** (see `netlify.toml`, `docs/netlify.md`), not Vercel.

**Don't deploy and don't push. Commit locally when everything passes** (`npm test`, `npx tsc --noEmit`, `npm run lint`).

Explain things to me in short, simple words. Anything I have to do myself (Supabase or Google dashboard settings) goes at the end as numbered click-by-click steps.

---

## 1. Price loophole (most important)
**Problem:** `lib/region.ts` → `detectCountry()` trusts the `x-vercel-ip-country` and `cf-ipcountry` headers. On Netlify nothing sets them, so:
- anyone can send `x-vercel-ip-country: PK` themselves, and
- without them the code falls back to **Accept-Language**, which the browser controls.

`app/api/billing/subscribe/route.ts` uses this to pick the Razorpay plan. So a US buyer who sets their browser language to `en-PK` pays the Tier 4 price ($3.99) instead of Tier 1 ($8.99).

**Fix:**
- **Read the country from Netlify's own geolocation.** Check Netlify's current docs for which header the Next.js runtime passes to server code (e.g. `x-nf-geo`, base64 JSON with `country.code`, or `x-country`). Don't guess: confirm it in the docs or in `@netlify/plugin-nextjs` source, and say which one you used and why it can't be faked by the client.
- **Trust headers by host:** only trust `x-vercel-ip-country` when running on Vercel (`process.env.VERCEL`), and `cf-ipcountry` only if we actually sit behind Cloudflare (we don't today, so drop it).
- **No language guessing in production.** If there's no trusted IP country, use the default (Tier 1, USD), for both **display and checkout**, so the price shown always matches the price charged. Keep the Accept-Language fallback for local development only.
- **Tests:** spoofed `x-vercel-ip-country` on Netlify is ignored; Accept-Language doesn't change the production price; the Netlify geo header sets the country; display and subscribe always pick the same priceKey.

## 2. Cancel done in the Razorpay dashboard isn't shown
If a subscription is cancelled from the Razorpay dashboard (not our Cancel button), `cancel_at_period_end` is never set, so the app doesn't show "cancels on <date>".
- In `handleWebhook` (`lib/billing.ts`), set `cancel_at_period_end` from the subscription entity **if Razorpay's webhook payload tells us** a cancel at cycle end is scheduled. Check Razorpay's subscription entity docs.
- If the payload has no reliable field for it, leave the code as is and tell me so. Don't invent a field.

## 3. Junk file
Delete `sh.exe.stackdump` from the project folder (untracked) and add `*.stackdump` to `.gitignore`.

## 4. "Continue with Google" shows no hand pointer
`.btn` / `.btn-primary` in `app/globals.css` have no `cursor-pointer`. Tailwind v4 no longer gives buttons a pointer by default.
- Add `cursor-pointer` to the shared button styles, so **every** button gets it, not just Google.
- Keep `disabled:cursor-not-allowed`.
- Check other clickable non-link elements that use these classes.

## 5. Google doesn't let me choose an account
`components/auth/GoogleButton.tsx` calls `signInWithOAuth` without a prompt, so Google silently reuses the last account.
- Pass `queryParams: { prompt: "select_account" }` in the options, so the account chooser always shows.

## 6. After logging in from the landing page, I land on the landing page again
Likely cause: the `redirectTo` URL (`<origin>/auth/callback` or `/auth/callback?next=…`) isn't in Supabase's **Redirect URLs** allow-list. Supabase then falls back to the **Site URL** (the landing page) with `?code=…`. The landing page isn't in the `proxy.ts` matcher and nothing exchanges that code, so the user ends up back on the landing page, not logged in.

Fix in code (it should work even if the dashboard is wrong):
- If a request to `/` arrives with a `code` query parameter, redirect it to `/auth/callback?code=…` so the session is created. Keep it narrow: only the `code` param, no open redirects. Next 16's proxy matcher syntax may differ, so check the docs.
- After a successful login, the user must land on `/app` (or on a safe `next`, via `safeNext`), never the landing page.
- Check the landing page and the marketing nav: if a signed-in user clicks "Log in", they should go to `/app`.
- Test this: reproduce in the browser preview if possible, or write a unit test for the redirect logic in `gate` / `proxy`.

Then tell me exactly what to check in the dashboards (numbered clicks):
- **Supabase** → Authentication → URL Configuration: the Site URL, and the Redirect URLs to add (e.g. `https://<site>/auth/callback` and `https://<site>/auth/callback?**` for `next`, plus `http://localhost:3000/auth/callback**` for local).
- **Google Cloud** OAuth client: the authorized redirect URI must be Supabase's callback URL.

---

## Rules
- Smallest change that fully fixes each item. Reuse the existing patterns in `lib/` and the tests.
- Never trust the browser for price or country.
- Don't change prices, plans or Razorpay plan IDs.
- One commit (or one per item) with clear messages. **No push, no deploy.**

## Done means
- All 6 items are fixed or explained.
- Tests, typecheck and lint pass.
- Committed locally.
- A short summary in simple words, plus my dashboard steps.

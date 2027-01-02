# Admin hub

A separate small website for staff, in the `admin-hub/` folder, hosted on Vercel. It uses the same Supabase database as
the main app.

- **Sign-in:** Google, then a 6-digit code from an authenticator app. Only people listed in `admin_users` get in.
- **Auto sign-out:** after 15 minutes of no activity.
- **Pages:** Dashboard, Customers (with plan, pages used, documents), Subscriptions (cancel a plan), Failed jobs, Uptime, Admin
  users (superadmin adds or removes admins), Audit log (every sign-in and action).
- **Cancel plan** does the same thing as the customer's own Cancel button: Razorpay cancels at the end of the paid
  period, and the app shows "Cancels on …".

Run it locally: `npm --prefix admin-hub install`, put the three Supabase lines from `.env.local` into
`admin-hub/.env.local`, then `npm --prefix admin-hub run dev` and open http://localhost:3100.

## Setup (once)

### 1. Database (Supabase)

1. Open supabase.com → your InvoicePulls project → **SQL Editor** → **New query**.
2. Paste all of `supabase/migrations/20261207000000_admin_hub.sql` → **Run**. You should see "Success".
3. Make yourself the first superadmin. You must have signed in to the main app with Google once. New query, put your
   Google email in, **Run**:
   ```sql
   insert into public.admin_users (user_id, email, role)
   select id, email, 'superadmin' from auth.users where email = 'you@gmail.com';
   ```
   It should say **1 row**. 0 rows = that email never signed in to the main app.

### 2. Vercel

1. vercel.com → **Add New…** → **Project**.
2. Find the **invoicepdf** repository → **Import**.
3. **Root Directory** → **Edit** → pick **admin-hub** → **Continue**.
4. **Framework Preset** should say **Next.js**. Leave build settings as they are.
5. Open **Environment Variables** and add these 5 (name on the left, value on the right). Copy the values from Netlify
   (Site configuration → Environment variables) or from the main app's `.env.local`:
   - `NEXT_PUBLIC_SUPABASE_URL`
   - `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`
   - `SUPABASE_SERVICE_ROLE_KEY`
   - `RAZORPAY_KEY_ID`
   - `RAZORPAY_KEY_SECRET`
6. Click **Deploy** and wait for "Congratulations".
7. Copy the public site address: project **Overview** → **Domains** (like `https://invoicepdf-admin.vercel.app`). Not
   an address with your team name in it (`...-samudraroy007-3417.vercel.app`): those ask for a Vercel login.
8. Optional: project **Settings** → **Build and Deployment** → **Root Directory** → turn on **Skip deployments when there
   are no changes to the root directory** (so main-app changes don't rebuild the hub).

### 3. Link it from the main site (optional)

So `<main site>/admin-hub` opens the hub:

1. Netlify → your site → **Site configuration** → **Environment variables** → **Add a variable**.
2. Key `ADMIN_HUB_URL`, value your Vercel address with no slash at the end (like `https://invoicepdf-admin.vercel.app`) → **Create variable**.
3. **Deploys** → **Trigger deploy** → **Deploy site**. The link works after this deploy.

### 4. Tell Supabase the hub's address

1. Supabase → **Authentication** → **URL Configuration** → **Redirect URLs** → **Add URL**.
2. Add your Vercel address + `/api/admin/auth/callback`, for example
   `https://invoicepdf-admin.vercel.app/api/admin/auth/callback` → **Save**.
3. For local testing also add `http://localhost:3100/api/admin/auth/callback`.

Skip this and Google sign-in lands on the main app instead of the hub.

### 5. First sign-in

1. Open `https://<your-vercel-address>/admin/login` → **Continue with Google**.
2. A QR code appears. Scan it with Google Authenticator (or Authy / 1Password) → type the 6 digits → **Verify**.
3. You're on the Dashboard. Next time you only type the 6 digits.

### 6. Uptime monitor and Discord alerts

The database checks the customer site every 5 minutes. After two failed checks in a row it posts to Discord, and again
when the site is back. It can't tell you that Supabase itself is down.

1. Deploy the main site and the hub first. `<main site>/internal/health` must show `{"ok":true}`.
2. Supabase → **SQL Editor** → **New query** → paste all of `supabase/migrations/20270102000000_uptime_monitor.sql` → **Run**.
3. New query. Put in your site address and your Discord webhook address (the `ALERT_WEBHOOK_URL` value in `.env.local`) → **Run**:
   ```sql
   update public.uptime_monitor set url = 'https://<main site>/internal/health', webhook_url = 'https://discord.com/api/webhooks/...';
   ```
4. Within about 3 minutes Discord says "InvoicePulls uptime monitor is on". The hub's **Uptime** page shows **Up**.

To turn it off (before planned work, say): `update public.uptime_monitor set url = null, request_id = null, up = null, failing_since = null;`. Turn it
on again with step 3.

To add another admin: they sign in to the main app with Google once, then you open **Admin users** → type their email →
**Add or change role**.

Lost your phone? Supabase → **SQL Editor**, run this with your email, and the hub shows a new QR code at the next
sign-in:
```sql
delete from auth.mfa_factors where user_id = (select id from auth.users where email = 'you@gmail.com');
```

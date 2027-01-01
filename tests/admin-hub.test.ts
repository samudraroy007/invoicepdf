// Admin hub SQL (supabase/migrations/20261207000000_admin_hub.sql): the dashboard and customer reports, and that browser
// roles can't reach any of it (PGlite, real migrations).
import assert from "node:assert/strict";
import { before, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { asService, asUser, givePlan, migrate } from "./pglite.ts";

const A = "00000000-0000-4000-8000-00000000000a", B = "00000000-0000-4000-8000-00000000000b";
const db = new PGlite();

before(async () => {
  await migrate(db);
  await db.query("insert into auth.users (id, email) values ($1, 'a@example.com'), ($2, 'b@example.com')", [A, B]);
  await givePlan(db, [A], 500);
  await db.query(
    "insert into public.usage_records (user_id, kind, pages, period_start) values ($1, 'invoice', 7, date_trunc('month', now() at time zone 'utc')::date), ($1, 'invoice', 3, date '2000-01-01')",
    [A]);
  await asService(db, "insert into public.admin_users (user_id, email, role) values ($1, 'a@example.com', 'superadmin')", [A]);
});

test("admin_stats counts customers, live plans and this month's pages only", async () => {
  const { rows } = await asService<{ s: Record<string, unknown> }>(db, "select public.admin_stats() s");
  assert.equal(rows[0].s.users, 2);
  assert.equal(rows[0].s.pages_this_month, 7);
  assert.deepEqual(rows[0].s.live_plans, { business: 1 });
});

test("admin_list_customers: plan, this month's pages, search and one-customer filter", async () => {
  const all = await asService<{ email: string; plan: string | null; pages_this_month: number }>(db, "select * from public.admin_list_customers()");
  const a = all.rows.find((r) => r.email === "a@example.com");
  assert.equal(all.rows.length, 2);
  assert.equal(a?.plan, "business");
  assert.equal(Number(a?.pages_this_month), 7);
  const found = await asService<{ email: string }>(db, "select * from public.admin_list_customers('b@ex')");
  assert.deepEqual(found.rows.map((r) => r.email), ["b@example.com"]);
  const one = await asService<{ email: string }>(db, "select * from public.admin_list_customers(null, $1)", [A]);
  assert.deepEqual(one.rows.map((r) => r.email), ["a@example.com"]);
});

test("page limit reset: the hub's write to page_topups is allowed, and a double click gives the pages back once", async () => {
  // Same statement as resetPageLimit's upsert in admin-hub/src/app/admin/actions.ts.
  for (let click = 0; click < 2; click++) {
    await asService(db, "insert into public.page_topups (user_id, provider_order_id, pages, amount, currency, period_start) values ($1, 'admin_reset_a_7', 7, 0, 'USD', date_trunc('month', now() at time zone 'utc')::date) on conflict (provider_order_id) do nothing", [A]);
  }
  const { rows } = await asService<{ n: number }>(db, "select sum(pages)::int n from public.page_topups where user_id = $1 and provider_order_id like 'admin_reset_%'", [A]);
  assert.equal(rows[0].n, 7);
});

test("admin_weekly: each customer once per step, in the week of the first time, even after the document is gone", async () => {
  const users = [1, 2, 3].map((n) => `00000000-0000-4000-8000-0000000000c${n}`);
  const [x, y, z] = users;
  const monday = "(date_trunc('week', now() at time zone 'utc') at time zone 'utc')";
  await db.exec("delete from public.usage_records; delete from public.subscriptions; delete from auth.users where email in ('b@example.com')");
  for (const u of users) await db.query("insert into auth.users (id) values ($1)", [u]);
  await db.exec(`update public.profiles set created_at = ${monday} - interval '1 second'`); // last week, just
  await db.exec(`update public.profiles set created_at = ${monday} where user_id = '${x}'`);
  // x: the file is long deleted, only its usage is left; then a newer document. y: a document this week. z: nothing.
  await db.query(`insert into public.usage_records (user_id, kind, pages, period_start, created_at) values ($1, 'invoice', 1, current_date, ${monday} - interval '8 days')`, [x]);
  for (const u of [x, y]) await db.query("insert into public.documents (user_id, kind, file_name, storage_path, size_bytes, pages, status) values ($1::uuid, 'invoice', 'a.pdf', $1::text || '/a', 1, 1, 'ready')", [u]);
  for (const ago of ["0 days", "7 days"]) await db.query(`insert into public.exports (user_id, format, document_ids, created_at) values ($1, 'csv', array[gen_random_uuid()], ${monday} - interval '${ago}')`, [x]);
  const plan = (u: string, id: string, planId: string, start: string | null) => db.query("insert into public.subscriptions (user_id, plan, status, provider_subscription_id, provider_plan_id, monthly_page_limit, current_period_start) values ($1, 'pro', 'cancelled', $2, $3, 1, $4)", [u, id, planId, start]);
  await plan(x, "s1", "plan_1", new Date().toISOString());
  await plan(x, "s2", "plan_1", new Date().toISOString());
  await plan(y, "s3", "admin", new Date().toISOString()); // given by an admin
  await plan(z, "s4", "plan_1", null); // never paid
  const { rows } = await asService<Record<string, unknown>>(db, "select signups::int, first_uploads::int, first_exports::int, paid::int from public.admin_weekly(3)");
  assert.deepEqual(rows, [
    { signups: 1, first_uploads: 1, first_exports: 0, paid: 1 },
    { signups: 3, first_uploads: 0, first_exports: 1, paid: 0 },
    { signups: 0, first_uploads: 1, first_exports: 0, paid: 0 },
  ]);
  assert.equal((await asService(db, "select * from public.admin_weekly()")).rows.length, 12);
});

test("signed-in customers and anon can't read admin tables or run the admin reports", async () => {
  for (const user of [A, null]) {
    for (const sql of ["select * from public.admin_users", "select * from public.admin_audit_logs", "select public.admin_stats()", "select * from public.admin_list_customers()", "select * from public.admin_weekly()"]) {
      await assert.rejects(asUser(db, user, sql), /permission denied/, `${user ?? "anon"}: ${sql}`);
    }
  }
});

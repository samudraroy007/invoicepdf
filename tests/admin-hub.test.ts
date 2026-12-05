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

test("signed-in customers and anon can't read admin tables or run the admin reports", async () => {
  for (const user of [A, null]) {
    for (const sql of ["select * from public.admin_users", "select * from public.admin_audit_logs", "select public.admin_stats()", "select * from public.admin_list_customers()"]) {
      await assert.rejects(asUser(db, user, sql), /permission denied/, `${user ?? "anon"}: ${sql}`);
    }
  }
});

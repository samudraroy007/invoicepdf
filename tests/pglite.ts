// In-process Postgres (PGlite) with the real migrations applied, on small stand-ins for what Supabase provides:
// the anon/authenticated/service_role roles, auth.users, auth.uid(), the storage tables, pg_cron and pg_net (which only records what it was asked to send). Roles get NO default
// table privileges (like a current Supabase project), but new functions are granted to the API roles by default (as
// Supabase does), so every table privilege tested comes from a migration and every function revoke is exercised.
// This checks the SQL, the GRANTs and the RLS policies; it is not a test against a real Supabase project.
import fs from "node:fs";
import { PGlite } from "@electric-sql/pglite";

export const SUPABASE_STANDIN = `
  create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
  grant usage on schema public to anon, authenticated;
  alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
  create schema auth;
  create table auth.users (id uuid primary key, email text, raw_user_meta_data jsonb not null default '{}');
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  grant usage on schema auth to anon, authenticated; grant execute on function auth.uid() to anon, authenticated;
  create schema storage;
  create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
  create table storage.objects (bucket_id text, name text);
  alter table storage.objects enable row level security;
  create function storage.foldername(name text) returns text[] language sql as $$ select string_to_array(name, '/') $$;
  create schema cron;
  create function cron.schedule(name text, schedule text, command text) returns bigint language sql as $$ select 1::bigint $$;
  create schema net;
  create table net.sent (id bigint generated always as identity, url text, body jsonb);
  create table net._http_response (id bigint, status_code int, timed_out boolean, error_msg text);
  create function net.http_get(url text, timeout_milliseconds int) returns bigint language sql as $$ insert into net.sent (url) values ($1) returning id $$;
  create function net.http_post(url text, body jsonb, timeout_milliseconds int) returns bigint language sql as $$ insert into net.sent (url, body) values ($1, $2) returning id $$;
`;

export async function migrate(db: PGlite) {
  await db.exec(SUPABASE_STANDIN);
  for (const f of fs.readdirSync("supabase/migrations").sort()) await db.exec(fs.readFileSync(`supabase/migrations/${f}`, "utf8"));
}

/** Runs SQL as service_role (bypasses RLS, but not GRANT checks), the role the server-side repository uses. */
export const asService = <T>(db: PGlite, sql: string, params: unknown[] = []) =>
  db.transaction(async (tx) => {
    await tx.exec("set local role service_role");
    return tx.query<T>(sql, params);
  });

/** Runs SQL as a signed-in user (or anon), the way PostgREST does: role + JWT subject for this transaction. */
export const asUser = <T>(db: PGlite, user: string | null, sql: string, params: unknown[] = []) =>
  db.transaction(async (tx) => {
    await tx.exec(`set local role ${user ? "authenticated" : "anon"}`);
    await tx.query("select set_config('request.jwt.claim.sub', $1, true)", [user ?? ""]);
    return tx.query<T>(sql, params);
  });

/** Gives users an active paid plan with a high page limit, for tests that queue more than the free allowance. */
export const givePlan = (db: PGlite, users: string[], pages = 1_000_000) =>
  Promise.all(users.map((u) => db.query(
    "insert into public.subscriptions (user_id, plan, status, provider_subscription_id, provider_plan_id, monthly_page_limit, current_period_end) values ($1::uuid, 'business', 'active', 'sub_test_' || $1::text, 'plan_test', $2, now() + interval '30 days')",
    [u, pages])));

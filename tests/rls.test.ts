// Runs the real migrations on PGlite (in-process Postgres) with small stand-ins for what Supabase provides:
// the anon/authenticated roles and their default grants, auth.users, auth.uid() and the storage tables.
// This checks the SQL and the RLS policies; it is not a test against a real Supabase project.
import assert from "node:assert/strict";
import fs from "node:fs";
import { before, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const db = new PGlite();
const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";

const SUPABASE_STANDIN = `
  create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
  grant usage on schema public to anon, authenticated, service_role;
  alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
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
`;

/** Runs SQL as a signed-in user (or anon), the way PostgREST does: role + JWT subject for this transaction. */
async function as<T>(user: string | null, sql: string, params: unknown[] = []) {
  return db.transaction(async (tx) => {
    await tx.exec(`set local role ${user ? "authenticated" : "anon"}`);
    await tx.query("select set_config('request.jwt.claim.sub', $1, true)", [user ?? ""]);
    return tx.query<T>(sql, params);
  });
}
const denied = async (p: Promise<unknown>) => assert.rejects(p, /permission denied/);

before(async () => {
  await db.exec(SUPABASE_STANDIN);
  for (const f of fs.readdirSync("supabase/migrations").sort()) await db.exec(fs.readFileSync(`supabase/migrations/${f}`, "utf8"));
  await db.query(`insert into auth.users (id, email, raw_user_meta_data) values ($1, 'a@example.com', '{"full_name":"  Ana Ray "}'), ($2, 'b@example.com', '{}')`, [A, B]);
});

test("signup creates a profile with the email and trimmed display name", async () => {
  const { rows } = await db.query<{ user_id: string; email: string; full_name: string | null }>("select user_id, email, full_name from public.profiles order by email");
  assert.deepEqual(rows.map((r) => [r.user_id, r.email, r.full_name]), [[A, "a@example.com", "Ana Ray"], [B, "b@example.com", null]]);
});

test("a confirmed email change is copied to the profile", async () => {
  await db.query("update auth.users set email = 'b2@example.com' where id = $1", [B]);
  assert.equal((await db.query<{ email: string }>("select email from public.profiles where user_id = $1", [B])).rows[0].email, "b2@example.com");
});

test("RLS: each user reads only their own profile; anon reads nothing", async () => {
  assert.deepEqual((await as<{ user_id: string }>(A, "select user_id from public.profiles")).rows.map((r) => r.user_id), [A]);
  assert.deepEqual((await as<{ user_id: string }>(B, "select user_id from public.profiles")).rows.map((r) => r.user_id), [B]);
  await denied(as(null, "select * from public.profiles"));
});

test("RLS: a user can rename themselves but not anyone else, and can't touch other columns", async () => {
  await as(A, "update public.profiles set full_name = 'Ana R.'");
  const other = await as(A, "update public.profiles set full_name = 'hacked' where user_id = $1", [B]);
  assert.equal(other.affectedRows, 0);
  assert.notEqual((await db.query<{ full_name: string | null }>("select full_name from public.profiles where user_id = $1", [B])).rows[0].full_name, "hacked");
  assert.equal((await db.query<{ full_name: string }>("select full_name from public.profiles where user_id = $1", [A])).rows[0].full_name, "Ana R.");
  await denied(as(A, "update public.profiles set email = 'x@evil.example'"));
  await denied(as(A, "update public.profiles set user_id = $1", [B]));
  await denied(as(A, "insert into public.profiles (user_id, email) values ($1, 'x@y.z')", [B]));
  await denied(as(A, "delete from public.profiles"));
  await assert.rejects(as(A, "update public.profiles set full_name = '   '"), /profiles_full_name_not_blank/);
});

test("RLS: documents are isolated per user and read-only to the browser roles", async () => {
  for (const [u, n] of [[A, "a.pdf"], [B, "b.pdf"]])
    await db.query("insert into public.documents (user_id, kind, file_name, storage_path, size_bytes, pages) values ($1::uuid, 'invoice', $2, $1::text || '/' || $2, 10, 1)", [u, n]);
  assert.deepEqual((await as<{ file_name: string }>(A, "select file_name from public.documents")).rows.map((r) => r.file_name), ["a.pdf"]);
  assert.deepEqual((await as<{ file_name: string }>(B, "select file_name from public.documents")).rows.map((r) => r.file_name), ["b.pdf"]);
  await denied(as(A, "insert into public.documents (user_id, kind, file_name, storage_path, size_bytes, pages) values ($1::uuid, 'invoice', 'x.pdf', $1::text || '/x.pdf', 1, 1)", [A]));
  await denied(as(A, "delete from public.documents"));
});

test("trigger functions can't be called directly by browser roles", async () => {
  await denied(as(A, "select public.handle_new_user()"));
  await denied(as(A, "select public.claim_extraction_job('w', 'invoice')"));
});

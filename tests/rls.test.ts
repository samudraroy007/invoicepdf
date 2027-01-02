// Runs the real migrations on PGlite (in-process Postgres) with small stand-ins for what Supabase provides:
// the anon/authenticated roles, auth.users, auth.uid() and the storage tables. Roles get NO default table
// privileges (like a current Supabase project), so every privilege tested here must come from a migration.
// This checks the SQL, the GRANTs and the RLS policies; it is not a test against a real Supabase project.
import assert from "node:assert/strict";
import { before, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { migrate } from "./pglite.ts";

const db = new PGlite();
const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";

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
  await migrate(db);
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

const READABLE = ["profiles", "documents", "invoices", "invoice_line_items", "bank_statements", "bank_transactions", "subscriptions", "usage_records", "audit_logs", "exports"];

test("privileges: authenticated can only SELECT the readable tables; anon has nothing; billing_events is service-only", async () => {
  const has = async (role: string, table: string, priv: string) =>
    (await db.query<{ ok: boolean }>("select has_table_privilege($1, $2, $3) as ok", [role, `public.${table}`, priv])).rows[0].ok;
  for (const t of READABLE) {
    assert.equal(await has("authenticated", t, "SELECT"), true, `authenticated SELECT ${t}`);
    for (const p of ["INSERT", "UPDATE", "DELETE", "TRUNCATE"]) assert.equal(await has("authenticated", t, p), false, `authenticated ${p} ${t}`);
  }
  for (const t of [...READABLE, "billing_events"])
    for (const p of ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE"]) {
      assert.equal(await has("anon", t, p), false, `anon ${p} ${t}`);
      if (t === "billing_events") assert.equal(await has("authenticated", t, p), false, `authenticated ${p} ${t}`);
    }
  const col = async (c: string) => (await db.query<{ ok: boolean }>("select has_column_privilege('authenticated', 'public.profiles', $1, 'UPDATE') as ok", [c])).rows[0].ok;
  assert.deepEqual([await col("full_name"), await col("email"), await col("user_id")], [true, false, false]);
});

test("RLS: every readable table is isolated per user", async () => {
  for (const u of [A, B]) {
    const doc = "(select id from public.documents where user_id = $1::uuid)";
    await db.query(`insert into public.extraction_jobs (user_id, document_id, kind) values ($1::uuid, ${doc}, 'invoice')`, [u]);
    await db.query(`insert into public.invoices (user_id, document_id) values ($1::uuid, ${doc})`, [u]);
    await db.query("insert into public.invoice_line_items (user_id, invoice_id, position) select user_id, id, 0 from public.invoices where user_id = $1::uuid", [u]);
    await db.query(`insert into public.bank_statements (user_id, document_id) values ($1::uuid, ${doc})`, [u]);
    await db.query("insert into public.bank_transactions (user_id, statement_id, position) select user_id, id, 0 from public.bank_statements where user_id = $1::uuid", [u]);
    await db.query("insert into public.subscriptions (user_id, plan, status, provider_subscription_id, provider_plan_id, monthly_page_limit) values ($1::uuid, 'pro', 'active', 'sub_' || $1::text, 'plan_x', 100)", [u]);
    await db.query("insert into public.usage_records (user_id, kind, pages, period_start) values ($1::uuid, 'invoice', 1, '2026-11-01')", [u]);
    await db.query("insert into public.audit_logs (user_id, actor, action) values ($1::uuid, 'user', 'test')", [u]);
    await db.query(`insert into public.exports (user_id, format, document_ids) values ($1::uuid, 'csv', array[${doc}])`, [u]);
  }
  for (const t of READABLE)
    for (const u of [A, B]) {
      const { rows } = await as<{ user_id: string }>(u, `select user_id from public.${t}`);
      assert.ok(rows.length > 0 && rows.every((r) => r.user_id === u), `${t}: ${u} sees only own rows`);
    }
  await denied(as(null, "select 1 from public.documents"));
  await denied(as(A, "select 1 from public.billing_events"));
});

test("extraction_jobs is server-only: no browser privilege, no policy, owners can't read their own jobs", async () => {
  // Rows exist for both users (inserted above), with internal fields filled in.
  await db.query("update public.extraction_jobs set last_error = 'provider said: secret detail', locked_by = 'worker-x', model = 'm', cost_usd = 1.5");
  for (const role of ["anon", "authenticated"])
    for (const p of ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"])
      assert.equal((await db.query<{ ok: boolean }>("select has_table_privilege($1, 'public.extraction_jobs', $2) as ok", [role, p])).rows[0].ok, false, `${role} ${p}`);
  for (const c of ["last_error", "locked_by", "model", "cost_usd", "status"])
    assert.equal((await db.query<{ ok: boolean }>("select has_column_privilege('authenticated', 'public.extraction_jobs', $1, 'SELECT') as ok", [c])).rows[0].ok, false, c);
  assert.equal((await db.query("select 1 from pg_policies where schemaname = 'public' and tablename = 'extraction_jobs'")).rows.length, 0);
  for (const u of [A, B, null]) {
    await denied(as(u, "select last_error, locked_by, model, cost_usd from public.extraction_jobs"));
    await denied(as(u, "select count(*) from public.extraction_jobs"));
  }
  // The server still reads it.
  assert.ok((await svc<{ n: number }>("select count(*)::int as n from public.extraction_jobs")).rows[0].n >= 2);
});

const QUEUE_FUNCTIONS = [
  "enqueue_extraction_job(uuid, uuid, int, int)",
  "rate_limit_extraction_job(uuid, text, int, int, text, text)",
  "claim_extraction_job(text, text, int)",
  "renew_extraction_lease(uuid, text, int, int)",
  "fail_extraction_job(uuid, text, int, boolean, int, text, text)",
  "complete_extraction_job(uuid, text, int, uuid, uuid, bigint, text, text, text, jsonb, jsonb, jsonb, jsonb)",
  "save_document_state(uuid, uuid, bigint, text, text, text, jsonb, jsonb, jsonb, jsonb)",
];

test("queue functions: SECURITY INVOKER, empty search_path, execute for service_role only", async () => {
  for (const f of QUEUE_FUNCTIONS) {
    const { rows } = await db.query<{ definer: boolean; config: string[] | null }>(
      "select prosecdef as definer, proconfig as config from pg_proc where oid = $1::regprocedure", [`public.${f}`]);
    assert.equal(rows[0].definer, false, `${f} is SECURITY INVOKER`);
    assert.deepEqual(rows[0].config, ['search_path=""'], `${f} search_path`);
    const can = async (role: string) => (await db.query<{ ok: boolean }>("select has_function_privilege($1, $2, 'EXECUTE') as ok", [role, `public.${f}`])).rows[0].ok;
    assert.deepEqual([await can("anon"), await can("authenticated"), await can("service_role")], [false, false, true], f);
    // PUBLIC holds no EXECUTE either (an ACL entry with an empty grantee is PUBLIC).
    const pub = await db.query("select 1 from pg_proc p, aclexplode(p.proacl) a where p.oid = $1::regprocedure and a.grantee = 0", [`public.${f}`]);
    assert.equal(pub.rows.length, 0, `${f} PUBLIC`);
  }
  assert.equal((await db.query("select 1 from pg_proc where oid = to_regprocedure('public.claim_extraction_job(text, text)')")).rows.length, 0, "old claim removed");
});

test("trigger functions can't be called directly by browser roles", async () => {
  await denied(as(A, "select public.handle_new_user()"));
  await denied(as(A, "select public.claim_extraction_job('w', 'invoice', 150)"));
  await denied(as(A, "select public.enqueue_extraction_job(gen_random_uuid(), gen_random_uuid())"));
  await denied(as(A, "select public.rate_limit_extraction_job(gen_random_uuid(), 'w', 1, 60, 'e', 'e')"));
  await denied(as(A, "select public.renew_extraction_lease(gen_random_uuid(), 'w', 1, 150)"));
  await denied(as(A, "select public.fail_extraction_job(gen_random_uuid(), 'w', 1, false, 0, 'e', 'e')"));
  await denied(as(A, "select * from public.complete_extraction_job(gen_random_uuid(), 'w', 1, gen_random_uuid(), gen_random_uuid(), 1, 'failed', null, null, '[]', null, null, null)"));
});

// ---------- service_role (server-side backend): exact privileges, schema additions ----------

const C = "00000000-0000-4000-8000-00000000000c";
const D1 = "00000000-0000-4000-8000-0000000000d1";
const ALL_PRIVS = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"];
const SERVICE_ROLE_MATRIX: Record<string, string[]> = {
  documents: ["SELECT", "INSERT", "UPDATE", "DELETE"],
  extraction_jobs: ["SELECT", "INSERT", "UPDATE"],
  invoices: ["SELECT", "INSERT", "UPDATE", "DELETE"],
  invoice_line_items: ["SELECT", "INSERT", "DELETE"],
  usage_records: ["SELECT", "INSERT"],
  extraction_starts: ["SELECT", "INSERT", "UPDATE", "DELETE"], // daily extraction limit; delete = old days
  provider_cooldowns: ["SELECT", "INSERT", "UPDATE"],
  audit_logs: ["INSERT"],
  exports: ["SELECT", "INSERT", "DELETE"], // delete: per-user history trim
  upload_intents: ["SELECT", "INSERT", "UPDATE", "DELETE"], // direct uploads: server-only; delete = cleanup
  subscriptions: ["SELECT", "INSERT", "UPDATE"], // billing: subscribe route + webhook
  billing_events: ["SELECT", "INSERT", "UPDATE"], // webhook inbox
  profiles: ["SELECT"], // admin hub: customer emails, read only
  admin_users: ["SELECT", "INSERT", "UPDATE"], // admin hub: who may sign in
  admin_audit_logs: ["SELECT", "INSERT"], // admin hub: append-only
  uptime_outages: ["SELECT"], // uptime_monitor has column grants only: its webhook address stays hidden
  blocked_emails: ["SELECT", "INSERT", "DELETE"], // admin hub: block on delete, unblock
  clients: ["SELECT", "INSERT", "DELETE"], // client folders: created and deleted, never renamed
  export_templates: ["SELECT", "INSERT", "UPDATE", "DELETE"], // saved templates are edited in place
  team_members: ["SELECT", "INSERT", "DELETE"], // team invitations
  page_topups: ["SELECT", "INSERT"], // one row per paid top-up order
  api_keys: ["SELECT", "INSERT", "UPDATE"], // hashed keys; revoke is an update
  supplier_accounts: ["SELECT", "INSERT", "UPDATE", "DELETE"], // remembered ledgers
  webhooks: ["SELECT", "INSERT", "UPDATE", "DELETE"], // server-only: signing secrets
  inbound_addresses: ["SELECT", "INSERT", "UPDATE", "DELETE"], // server-only: address tokens
  accounting_connections: ["SELECT", "INSERT", "UPDATE", "DELETE"], // server-only: encrypted OAuth tokens
  accounting_sends: ["SELECT", "INSERT", "UPDATE", "DELETE"], // what was sent where; a failed claim is deleted
};

/** Runs SQL as service_role (bypasses RLS, but not GRANT checks). */
const svc = <T>(sql: string, params: unknown[] = []) =>
  db.transaction(async (tx) => {
    await tx.exec("set local role service_role");
    return tx.query<T>(sql, params);
  });

test("service_role: exact table privileges; every other public table stays closed", async () => {
  const tables = (await db.query<{ tablename: string }>("select tablename from pg_tables where schemaname = 'public' order by 1")).rows.map((r) => r.tablename);
  assert.ok(tables.length >= 11 && Object.keys(SERVICE_ROLE_MATRIX).every((t) => tables.includes(t)));
  for (const t of tables) {
    const granted: string[] = [];
    for (const p of ALL_PRIVS)
      if ((await db.query<{ ok: boolean }>("select has_table_privilege('service_role', $1, $2) as ok", [`public.${t}`, p])).rows[0].ok) granted.push(p);
    assert.deepEqual(granted, SERVICE_ROLE_MATRIX[t] ?? [], `service_role privileges on ${t}`);
  }
  for (const t of ["bank_statements", "bank_transactions"]) await denied(svc(`select 1 from public.${t}`));
  assert.equal((await db.query<{ ok: boolean }>("select has_schema_privilege('service_role', 'public', 'USAGE') as ok")).rows[0].ok, true);
});

test("service_role: no default table privileges exist, and anon is untouched", async () => {
  assert.equal((await db.query("select 1 from pg_default_acl where defaclobjtype = 'r'")).rows.length, 0);
  for (const t of ["documents", "invoices", "audit_logs", "usage_records"])
    assert.equal((await db.query<{ ok: boolean }>("select has_table_privilege('anon', $1, 'SELECT') as ok", [`public.${t}`])).rows[0].ok, false);
});

test("documents: on_hold and gemini are accepted, unknown values and bad JSON are rejected", async () => {
  await db.query("insert into auth.users (id, email) values ($1, 'c@example.com')", [C]);
  const ins = (id: string, status: string, extractor: string | null, quality: string | null = null) =>
    svc("insert into public.documents (id, user_id, kind, file_name, storage_path, size_bytes, pages, status, extractor, quality) values ($1::uuid, $2::uuid, 'invoice', 'c.pdf', $2::text || '/' || $1::text, 1, 1, $3, $4, $5::jsonb)", [id, C, status, extractor, quality]);
  await ins(D1, "on_hold", "gemini", '{"warnings":[],"acknowledgedAt":null}');
  const { rows } = await db.query<{ status: string; extractor: string; quality: { warnings: unknown[] } }>("select status, extractor, quality from public.documents where id = $1", [D1]);
  assert.deepEqual([rows[0].status, rows[0].extractor, rows[0].quality.warnings], ["on_hold", "gemini", []]);
  await assert.rejects(ins("00000000-0000-4000-8000-0000000000d2", "archived", null), /documents_status_check/);
  await assert.rejects(ins("00000000-0000-4000-8000-0000000000d3", "queued", "gpt"), /documents_extractor_check/);
  for (const s of ["queued", "processing", "needs_review", "ready", "failed"]) await ins(crypto.randomUUID(), s, null);
  for (const e of ["claude", "heuristic"]) await ins(crypto.randomUUID(), "queued", e);
});

test("documents.version starts at 1 and increments on every update", async () => {
  const v = async () => Number((await db.query<{ version: string }>("select version from public.documents where id = $1", [D1])).rows[0].version);
  assert.equal(await v(), 1);
  await svc("update public.documents set error = 'x' where id = $1", [D1]);
  assert.equal(await v(), 2);
  await svc("update public.documents set status = 'queued' where id = $1", [D1]);
  assert.equal(await v(), 3);
  await denied(as(A, "select public.bump_document_version()"));
});

test("invoices: corrections must be an array of at most 500; reviewed_at is stored", async () => {
  const put = (corrections: string) => svc("insert into public.invoices (user_id, document_id, corrections) values ($1::uuid, $2::uuid, $3::jsonb)", [C, D1, corrections]);
  await assert.rejects(put("{}"), /invoices_corrections_array_max_500/);
  await assert.rejects(put('"text"'), /invoices_corrections_array_max_500/);
  await assert.rejects(put("null"), /not-null|invoices_corrections_array_max_500/);
  await assert.rejects(put(JSON.stringify(Array.from({ length: 501 }, (_, i) => ({ field: "f", n: i })))), /invoices_corrections_array_max_500/);
  await put(JSON.stringify(Array.from({ length: 500 }, (_, i) => ({ field: "f", n: i }))));
  await svc("update public.invoices set corrections = '[]', reviewed_at = now() where document_id = $1", [D1]);
  const { rows } = await db.query<{ corrections: unknown[]; reviewed_at: Date | null }>("select corrections, reviewed_at from public.invoices where document_id = $1", [D1]);
  assert.deepEqual([rows[0].corrections, rows[0].reviewed_at !== null], [[], true]);
  await svc("delete from public.invoice_line_items");
  await db.query("update public.invoices set corrections = default where document_id = $1", [D1]);
});

test("service_role: job queue, idempotent usage, append-only audit log, cascading delete", async () => {
  await svc("insert into public.extraction_jobs (user_id, document_id, kind) values ($1::uuid, $2::uuid, 'invoice')", [C, D1]);
  await svc("insert into public.invoice_line_items (user_id, invoice_id, position) select user_id, id, 0 from public.invoices where document_id = $1", [D1]);
  const claimed = await svc<{ status: string; attempts: number }>("select status, attempts from public.claim_extraction_job('w', 'invoice', 150)");
  assert.deepEqual([claimed.rows[0].status, claimed.rows[0].attempts], ["running", 1]);

  const job = (await db.query<{ id: string }>("select id from public.extraction_jobs where document_id = $1", [D1])).rows[0].id;
  const usage = () => svc("insert into public.usage_records (user_id, document_id, job_id, kind, pages, period_start) values ($1::uuid, $2::uuid, $3::uuid, 'invoice', 1, '2026-11-01') on conflict (job_id) do nothing", [C, D1, job]);
  assert.equal((await usage()).affectedRows, 1);
  assert.equal((await usage()).affectedRows, 0);

  await svc("insert into public.audit_logs (user_id, actor, action) values ($1::uuid, 'system', 'test')", [C]);
  await denied(svc("update public.audit_logs set action = 'x'"));
  await denied(svc("delete from public.audit_logs"));
  await denied(svc("select * from public.audit_logs"));

  await svc("delete from public.documents where id = $1", [D1]); // children go via ON DELETE CASCADE, which needs no grant on them
  for (const t of ["extraction_jobs", "invoices", "invoice_line_items"])
    assert.equal((await db.query<{ n: number }>(`select count(*)::int as n from public.${t} where user_id = $1`, [C])).rows[0].n, 0, t);
});

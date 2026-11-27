// Server-only Supabase admin client (config checks, lazy singleton, no session handling) and safe repository errors.
// Fake keys only; no network: createClient makes no request until a query is run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { logRepoError, RepoError, toRepoError } from "../lib/repo/errors.ts";
import { ADMIN_OPTIONS, checkAdminConfig, resetSupabaseAdmin, supabaseAdmin } from "../lib/supabase/admin.ts";

const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
const jwt = (payload: object) => `${b64({ alg: "HS256" })}.${b64(payload)}.fakesig`;
const SECRET = "sb_secret_FAKE_test_value_123";
const SERVICE_JWT = jwt({ role: "service_role", ref: "abcdefghij", iss: "supabase" });

/** Throws a config RepoError and its message (and serialised form) never contains `secret`. */
function rejectsSafely(fn: () => unknown, re: RegExp, secret?: string) {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof RepoError && e.code === "config", "a config RepoError");
    assert.match(e.message, re);
    if (secret) for (const s of [e.message, JSON.stringify(e), String(e)]) assert.ok(!s.includes(secret), "credential not echoed");
    return;
  }
  assert.fail("expected an error");
}

test("admin config: missing, wrong-kind and mismatched keys and bad URLs fail safely", () => {
  const url = "https://abcdefghij.supabase.co";
  rejectsSafely(() => checkAdminConfig(url, undefined), /SUPABASE_SERVICE_ROLE_KEY is not set/);
  rejectsSafely(() => checkAdminConfig(url, "   "), /not set/);
  for (const k of ["sb_publishable_FAKE_abc", jwt({ role: "anon", ref: "abcdefghij" }), "not-a-key-FAKE"])
    rejectsSafely(() => checkAdminConfig(url, k), /not a secret or service-role key/, k);
  const other = jwt({ role: "service_role", ref: "zzzzzzzzzz" });
  rejectsSafely(() => checkAdminConfig(url, other), /different Supabase project/, other);
  for (const u of ["", "not a url", "ftp://abcdefghij.supabase.co", "http://abcdefghij.supabase.co", "https://user:pw@abcdefghij.supabase.co", "https://x.supabase.co?k=1"])
    rejectsSafely(() => checkAdminConfig(u, SECRET), /NEXT_PUBLIC_SUPABASE_URL/, SECRET);

  assert.deepEqual(checkAdminConfig(url + "/", SERVICE_JWT), { url, key: SERVICE_JWT });
  assert.deepEqual(checkAdminConfig(url, ` ${SECRET}\n`), { url, key: SECRET });
  assert.equal(checkAdminConfig("http://127.0.0.1:54321", SECRET).url, "http://127.0.0.1:54321", "local Supabase CLI");
});

test("admin client: lazy, cached once valid, no session persistence/refresh/URL detection", () => {
  const saved = process.env.SUPABASE_SERVICE_ROLE_KEY;
  try {
    // Importing the module (above) did not need the key.
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    resetSupabaseAdmin();
    rejectsSafely(() => supabaseAdmin(), /not set/);
    rejectsSafely(() => supabaseAdmin(), /not set/); // failure is not cached

    process.env.SUPABASE_SERVICE_ROLE_KEY = SECRET;
    const a = supabaseAdmin();
    assert.equal(supabaseAdmin(), a, "one instance");
    const auth = a.auth as unknown as Record<string, unknown>;
    assert.equal(auth.persistSession, false);
    assert.equal(auth.autoRefreshToken, false);
    assert.equal(auth.detectSessionInUrl, false);
    assert.deepEqual(ADMIN_OPTIONS.auth, { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false });
  } finally {
    if (saved === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = saved;
    resetSupabaseAdmin();
  }
});

test("repo errors: SQLSTATE categories with fixed messages", () => {
  const cases: [unknown, string, string | undefined][] = [
    [{ code: "23505" }, "conflict", "23505"],
    [{ code: "40001" }, "conflict", "40001"],
    [{ code: "23514" }, "validation", "23514"],
    [{ code: "22P02" }, "validation", "22P02"],
    [{ code: "42501" }, "config", "42501"],
    [{ code: "08006" }, "unavailable", "08006"],
    [{ code: "PGRST116" }, "unavailable", undefined], // not a SQLSTATE: not carried
    [new Error("boom"), "unavailable", undefined],
    [null, "unavailable", undefined],
  ];
  for (const [raw, code, state] of cases) {
    const e = toRepoError("documents.insert", raw);
    assert.equal(e.code, code);
    assert.equal(e.sqlState, state);
    assert.equal(e.op, "documents.insert");
  }
  const nf = new RepoError("not_found", "documents.get");
  assert.equal(nf.message, "The record was not found.");
  assert.equal(toRepoError("x", nf), nf, "already safe: passed through");
});

test("repo errors: database messages, details, hints, SQL and contents never leak", () => {
  const pg = Object.assign(new Error('duplicate key value violates unique constraint "documents_pkey"'), {
    code: "23505",
    details: "Key (id)=(INVOICE ACME secret total 9999) already exists.",
    hint: "SELECT * FROM documents WHERE token = 'sb_secret_LEAK'",
    query: "INSERT INTO documents VALUES ('Acme Corp')",
  });
  const e = toRepoError("documents.insert", pg);
  const logged: string[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => void logged.push(a.map(String).join(" "));
  try {
    logRepoError(e);
  } finally {
    console.error = orig;
  }
  assert.deepEqual(logged, ["[repo] documents.insert failed: conflict (sqlstate 23505)"]);
  const surfaces = [e.message, String(e), JSON.stringify(e), logged[0]];
  for (const s of surfaces)
    for (const bad of ["duplicate key", "documents_pkey", "ACME", "9999", "sb_secret", "SELECT", "INSERT", "Acme", "stack"])
      assert.ok(!s.includes(bad), `${JSON.stringify(s)} leaks ${bad}`);
  assert.equal(e.cause, undefined, "no raw cause kept");
});

// Account flows against a stand-in for Supabase Auth (no network): validation, the calls made, and that a failed
// Supabase call is never reported as success. Plus route protection and key checks.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as auth from "../lib/auth.ts";
import { isSecretKey } from "../lib/supabase/config.ts";

type Err = { code?: string; message: string; status?: number } | null;
/** Records each call; `replies` sets what Supabase answers. */
function fakeAuth(replies: Partial<Record<string, { data?: unknown; error?: Err }>> = {}) {
  const calls: [string, unknown][] = [];
  const reply = (name: string) => (arg: unknown) => {
    calls.push([name, arg]);
    const r = replies[name] ?? {};
    return Promise.resolve({ data: r.data ?? { user: null, session: null }, error: r.error ?? null });
  };
  const methods = ["signUp", "signInWithPassword", "resend", "resetPasswordForEmail", "getUser", "updateUser", "verifyOtp", "exchangeCodeForSession"];
  const sb = { auth: Object.fromEntries(methods.map((m) => [m, reply(m)])) } as unknown as Parameters<typeof auth.logIn>[0];
  return { sb, calls };
}
const form = (o: Record<string, string>) => { const f = new FormData(); for (const [k, v] of Object.entries(o)) f.append(k, v); return f; };
const SITE = "https://app.example.test";

test("signup: validates, sends the name as metadata and asks for verification", async () => {
  const bad = fakeAuth();
  assert.deepEqual((await auth.signUp(bad.sb, form({ name: " ", email: "nope", password: "short" }), SITE))?.fields,
    { name: "Enter your full name.", email: "Enter a valid email address, like name@company.com.", password: "Use at least 8 characters." });
  assert.equal(bad.calls.length, 0, "invalid input never reaches Supabase");

  const ok = fakeAuth();
  assert.deepEqual(await auth.signUp(ok.sb, form({ name: " Ana Ray ", email: "Ana@Example.com ", password: "correct horse" }), SITE), { redirect: "/verify-email?sent=1" });
  assert.deepEqual(ok.calls[0], ["signUp", { email: "ana@example.com", password: "correct horse", options: { data: { full_name: "Ana Ray" }, emailRedirectTo: `${SITE}/auth/confirm?next=/app` } }]);

  // Email confirmation turned off: Supabase returns a session and the user goes straight in.
  const instant = fakeAuth({ signUp: { data: { user: {}, session: {} } } });
  assert.deepEqual(await auth.signUp(instant.sb, form({ name: "A", email: "a@b.co", password: "12345678" }), SITE), { redirect: "/app" });

  const taken = fakeAuth({ signUp: { error: { code: "user_already_exists", message: "User already registered", status: 422 } } });
  const r = await auth.signUp(taken.sb, form({ name: "A", email: "a@b.co", password: "12345678" }), SITE);
  assert.match(r!.error!, /couldn't create an account/);
  assert.doesNotMatch(r!.error!, /already exists/, "a stranger can't use sign-up to learn who has an account");
  assert.equal(r!.redirect, undefined, "a failed signup never moves on");
});

test("login: success follows a safe next; invalid credentials and unverified email are explained", async () => {
  const ok = fakeAuth();
  assert.deepEqual(await auth.logIn(ok.sb, form({ email: "a@b.co", password: "x", next: "/app/documents" })), { redirect: "/app/documents" });
  assert.deepEqual(await auth.logIn(ok.sb, form({ email: "a@b.co", password: "x", next: "//evil.example" })), { redirect: "/app" });

  const wrong = fakeAuth({ signInWithPassword: { error: { code: "invalid_credentials", message: "Invalid login credentials", status: 400 } } });
  assert.deepEqual(await auth.logIn(wrong.sb, form({ email: "a@b.co", password: "bad" })), { error: "Incorrect email or password." });

  const unverified = fakeAuth({ signInWithPassword: { error: { code: "email_not_confirmed", message: "Email not confirmed", status: 400 } } });
  assert.match((await auth.logIn(unverified.sb, form({ email: "a@b.co", password: "x" })))!.error!, /Verify your email/);

  const down = fakeAuth({ signInWithPassword: { error: { message: "fetch failed", status: 0 } } });
  assert.match((await auth.logIn(down.sb, form({ email: "a@b.co", password: "x" })))!.error!, /didn't respond/);
});

test("verification resend and password reset: neutral success, real errors shown", async () => {
  const ok = fakeAuth();
  assert.match((await auth.resendVerification(ok.sb, form({ email: "a@b.co" }), SITE))!.message!, /on its way/);
  assert.deepEqual(ok.calls[0], ["resend", { type: "signup", email: "a@b.co", options: { emailRedirectTo: `${SITE}/auth/confirm?next=/app` } }]);
  assert.match((await auth.requestPasswordReset(ok.sb, form({ email: "a@b.co" }), SITE))!.message!, /on its way/);
  assert.deepEqual(ok.calls[1], ["resetPasswordForEmail", "a@b.co"]);

  const limited = fakeAuth({ resetPasswordForEmail: { error: { code: "over_email_send_rate_limit", message: "rate", status: 429 } } });
  const r = await auth.requestPasswordReset(limited.sb, form({ email: "a@b.co" }), SITE);
  assert.match(r!.error!, /Too many attempts/);
  assert.equal(r!.message, undefined);
});

test("new password: needs the reset session, matching passwords, and a successful update", async () => {
  const noSession = fakeAuth();
  assert.match((await auth.setNewPassword(noSession.sb, form({ password: "newpass123", confirm: "newpass123" })))!.error!, /expired/);
  assert.deepEqual((await auth.setNewPassword(noSession.sb, form({ password: "newpass123", confirm: "other" })))?.fields, { confirm: "The passwords don't match." });

  const signedIn = { getUser: { data: { user: { id: "u1" } } } };
  const ok = fakeAuth(signedIn);
  assert.deepEqual(await auth.setNewPassword(ok.sb, form({ password: "newpass123", confirm: "newpass123" })), { redirect: "/app/settings?password=updated" });
  assert.deepEqual(ok.calls.at(-1), ["updateUser", { password: "newpass123" }]);

  const same = fakeAuth({ ...signedIn, updateUser: { error: { code: "same_password", message: "x", status: 422 } } });
  assert.match((await auth.setNewPassword(same.sb, form({ password: "newpass123", confirm: "newpass123" })))!.error!, /different/);
});

test("email links: token_hash or PKCE code become a session; anything else is refused", async () => {
  const ok = fakeAuth();
  assert.equal(await auth.confirmLink(ok.sb, new URLSearchParams("token_hash=abc&type=signup")), true);
  assert.deepEqual(ok.calls[0], ["verifyOtp", { token_hash: "abc", type: "signup" }]);
  assert.equal(await auth.confirmLink(ok.sb, new URLSearchParams("code=xyz")), true);
  assert.equal(await auth.confirmLink(ok.sb, new URLSearchParams("token_hash=abc&type=admin")), false);
  assert.equal(await auth.confirmLink(ok.sb, new URLSearchParams("")), false);
  const expired = fakeAuth({ verifyOtp: { error: { code: "otp_expired", message: "expired", status: 403 } } });
  assert.equal(await auth.confirmLink(expired.sb, new URLSearchParams("token_hash=abc&type=recovery")), false);
});

test("OAuth callback: code becomes a session and goes to a safe next; failures go back to login", async () => {
  const ok = fakeAuth();
  assert.equal(await auth.oauthCallback(ok.sb, new URLSearchParams("code=xyz")), "/app");
  assert.deepEqual(ok.calls, [["exchangeCodeForSession", "xyz"]]);
  assert.equal(await auth.oauthCallback(ok.sb, new URLSearchParams("code=xyz&next=/app/documents?x=1")), "/app/documents?x=1");
  for (const evil of ["//evil.example", "https://evil.example", "/	evil.example", "/%09/evil.example"].map(encodeURIComponent))
    assert.ok(!/evil/.test(new URL(await auth.oauthCallback(ok.sb, new URLSearchParams(`code=xyz&next=${evil}`)), "http://x.test").host), evil);
  assert.equal(await auth.oauthCallback(ok.sb, new URLSearchParams("code=xyz&next=//evil.example")), "/app");

  const none = fakeAuth();
  assert.equal(await auth.oauthCallback(none.sb, new URLSearchParams("")), "/login?error=oauth");
  assert.equal(await auth.oauthCallback(none.sb, new URLSearchParams("error=access_denied&error_description=denied&next=/app/exports")), "/login?error=oauth&next=%2Fapp%2Fexports");
  assert.equal(none.calls.length, 0, "no code, no exchange");

  const bad = fakeAuth({ exchangeCodeForSession: { error: { code: "bad_code_verifier", message: "invalid", status: 400 } } });
  assert.equal(await auth.oauthCallback(bad.sb, new URLSearchParams("code=xyz&next=/app/settings")), "/login?error=oauth&next=%2Fapp%2Fsettings");
});

test("route gate: /app and /api need a session; auth pages bounce signed-in users", () => {
  const g = (path: string, signedIn: boolean, configured = true, prod = true) => auth.gate(path, "?q=1", signedIn, configured, prod);
  assert.deepEqual(g("/app/documents", false), { kind: "login", next: "/app/documents?q=1" });
  assert.deepEqual(g("/app", false), { kind: "login", next: "/app?q=1" });
  assert.deepEqual(g("/api/documents", false), { kind: "deny", status: 401 });
  assert.deepEqual(g("/api/cleaner/parse", false), { kind: "deny", status: 401 });
  assert.deepEqual(g("/app/documents", true), { kind: "next" });
  assert.deepEqual(g("/login", true), { kind: "app" });
  assert.deepEqual(g("/reset-password", true), { kind: "next" });
  assert.deepEqual(g("/application", false), { kind: "next" }, "prefix match is by path segment");
  // Without Supabase settings: open locally in development, closed in production.
  assert.deepEqual(g("/app", false, false, false), { kind: "next" });
  assert.deepEqual(g("/app", false, false, true), { kind: "login", next: "/app" });
  assert.deepEqual(g("/api/export", false, false, true), { kind: "deny", status: 503 });
});

test("safeNext and secret-key detection", () => {
  for (const bad of ["https://evil.example", "//evil.example", "/\\evil.example", undefined, 42]) assert.equal(auth.safeNext(bad), "/app");
  assert.equal(auth.safeNext("/app/exports?x=1"), "/app/exports?x=1");
  const jwt = (role: string) => `h.${Buffer.from(JSON.stringify({ role })).toString("base64url")}.s`;
  assert.equal(isSecretKey(jwt("service_role")), true);
  assert.equal(isSecretKey("sb_secret_abc"), true);
  assert.equal(isSecretKey(jwt("anon")), false);
  assert.equal(isSecretKey("sb_publishable_abc"), false);
});

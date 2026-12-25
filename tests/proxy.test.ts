// proxy.ts against a stand-in Supabase client: which requests reach the page, which redirect, and that refreshed
// session cookies always reach the browser. Regression: a JWT that getClaims() accepts but getUser() rejects used to
// loop /login -> /app (proxy) -> /login (app layout).
import assert from "node:assert/strict";
import test from "node:test";
import { NextRequest } from "next/server";
import "./supabase-ssr-stub.mjs"; // must load before proxy.ts

type Fake = { claims: boolean; user: "ok" | "null" | "error"; refresh: boolean; calls: string[] };
const fake = (globalThis as unknown as { __fakeSupabase: Fake }).__fakeSupabase;
const { proxy } = await import("../proxy.ts");

async function hit(path: string, state: Partial<Fake>, init: { method?: string; headers?: Record<string, string> } = {}) {
  Object.assign(fake, { claims: false, user: "ok", refresh: false, ...state, calls: [] });
  const res = await proxy(new NextRequest(`http://app.test${path}`, init));
  const loc = res.headers.get("location");
  return { res, calls: fake.calls, to: loc && new URL(loc).pathname + new URL(loc).search, rendered: res.headers.get("x-middleware-next") === "1" };
}

for (const page of ["/login", "/signup"]) {
  test(`${page}: claims valid but getUser() returns no user -> page renders, no redirect`, async () => {
    const r = await hit(page, { claims: true, user: "null" });
    assert.equal(r.to, null);
    assert.ok(r.rendered);
    assert.deepEqual(r.calls, ["getClaims", "getUser"]);
  });

  test(`${page}: claims valid but getUser() errors -> page renders, no redirect`, async () => {
    const r = await hit(page, { claims: true, user: "error" });
    assert.equal(r.to, null);
    assert.ok(r.rendered);
  });

  test(`${page}: both checks confirm the user -> /app`, async () => {
    const r = await hit(page, { claims: true, user: "ok" });
    assert.equal(r.res.status, 307);
    assert.equal(r.to, "/app");
  });

  test(`${page}: signed out -> page renders without an Auth server round trip`, async () => {
    const r = await hit(page, { claims: false });
    assert.equal(r.to, null);
    assert.ok(r.rendered);
    assert.deepEqual(r.calls, ["getClaims"]);
  });
}

test("protected routes are unchanged: getClaims() alone decides, no extra getUser()", async () => {
  const out = await hit("/app/documents?q=x", { claims: false });
  assert.equal(out.to, "/login?next=%2Fapp%2Fdocuments%3Fq%3Dx");
  const api = await hit("/api/documents", { claims: false });
  assert.equal(api.res.status, 401);
  const inApp = await hit("/app", { claims: true, user: "null" });
  assert.ok(inApp.rendered, "the /app layout's own getUser() check handles revoked sessions there");
  assert.deepEqual(inApp.calls, ["getClaims"]);
});

test("refreshed session cookies reach the browser on render, redirect and deny", async () => {
  const cases = [
    { path: "/login", state: { claims: true, user: "null" as const } },
    { path: "/login", state: { claims: true, user: "ok" as const } },
    { path: "/app", state: { claims: true } },
    { path: "/app", state: { claims: false } },
    { path: "/api/documents", state: { claims: false } },
  ];
  for (const { path, state } of cases) {
    const { res } = await hit(path, { ...state, refresh: true });
    assert.equal(res.cookies.get("sb-test-auth-token")?.value, "refreshed", `${path} ${JSON.stringify(state)}`);
  }
  const { res } = await hit("/app", { claims: true, refresh: true });
  assert.equal(res.headers.get("cache-control"), "private, no-store", "setAll's cache headers are kept");
});

test("an OAuth code that Supabase sent to the landing page goes to /auth/callback, and nothing else is carried", async () => {
  for (const claims of [false, true]) {
    const r = await hit("/?code=abc-123&next=//evil.example&redirect=https://evil.example", { claims });
    assert.equal(r.res.status, 307);
    assert.equal(r.to, "/auth/callback?code=abc-123");
    assert.equal(new URL(r.res.headers.get("location")!).origin, "http://app.test");
  }
  assert.ok((await hit("/", { claims: false })).rendered, "the landing page without a code renders as before");
  assert.ok((await hit("/?code=", { claims: false })).rendered, "an empty code is not forwarded");
  const config = (await import("../proxy.ts")).config;
  const matches = (p: string) => new RegExp(`^${config.matcher[0]}$`).test(p);
  for (const p of ["/", "/pricing", "/app/documents/x.png", "/api/documents/x.txt", "/login"]) assert.ok(matches(p), p);
  for (const p of ["/_next/static/a.js", "/robots.txt", "/favicon.ico", "/internal/worker", "/worker/extraction"]) assert.ok(!matches(p), p);
});

test("every page gets a CSP with its own nonce, public pages never touch the session, API replies are left alone", async () => {
  const nonce = async (path: string, claims = true) => {
    const r = await hit(path, { claims });
    const policy = r.res.headers.get("content-security-policy") ?? "";
    assert.match(policy, /script-src 'self' 'nonce-[\w-]{36}' 'strict-dynamic'/, path);
    assert.doesNotMatch(policy.split(";").find((d) => d.includes("script-src"))!, /unsafe-inline/, path);
    assert.match(policy, /frame-ancestors 'self'/);
    return policy.match(/nonce-([\w-]+)/)![1];
  };
  assert.notEqual(await nonce("/app"), await nonce("/app"));
  await nonce("/app", false); // the redirect to login too
  await nonce("/privacy");
  assert.deepEqual((await hit("/privacy", { claims: true })).calls, []);
  assert.equal((await hit("/api/documents", { claims: true })).res.headers.get("content-security-policy"), null);
});

test("another site's page can't change anything through the visitor's session", async () => {
  const from = (site: string, method = "POST") => hit("/api/documents", { claims: true }, { method, headers: { "sec-fetch-site": site } });
  assert.equal((await from("cross-site")).res.status, 403);
  assert.equal((await from("cross-site", "DELETE")).res.status, 403);
  for (const ok of ["same-origin", "none"]) assert.ok((await from(ok)).rendered, ok);
  assert.ok((await from("cross-site", "GET")).rendered, "Xero and QuickBooks send people back with a GET");
});

test("requests over the limit get 429, counted per signed-in user, and stay open when the counter is down", async () => {
  const { limiter, LIMITS } = await import("../lib/rate-limit.ts");
  let hits = 1, bucket = "", fail = false;
  limiter.client = () => ({ rpc: (_: string, a: { p_bucket: string }) => ({ abortSignal: async () => ((bucket = a.p_bucket), fail ? { data: null, error: { code: "42883" } } : { data: hits, error: null }) }) }) as never;
  try {
    assert.ok((await hit("/api/documents", { claims: true })).rendered);
    assert.equal(bucket, "api:user-1");
    hits = LIMITS.costly + 1;
    const r = await hit("/api/billing/topup", { claims: true, refresh: true }, { method: "POST" });
    assert.deepEqual([r.res.status, r.res.headers.get("retry-after"), bucket], [429, "60", "costly:user-1"]);
    assert.equal(r.res.cookies.get("sb-test-auth-token")?.value, "refreshed");
    assert.ok((await hit("/api/documents", { claims: true })).rendered, "ordinary routes have the higher limit");
    fail = true;
    assert.ok((await hit("/api/export", { claims: true })).rendered);
  } finally {
    limiter.client = null;
  }
});

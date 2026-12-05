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

async function hit(path: string, state: Partial<Fake>) {
  Object.assign(fake, { claims: false, user: "ok", refresh: false, ...state, calls: [] });
  const res = await proxy(new NextRequest(`http://app.test${path}`));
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
  assert.deepEqual(config.matcher[0], { source: "/", has: [{ type: "query", key: "code" }] }, "only / with ?code reaches the proxy");
});

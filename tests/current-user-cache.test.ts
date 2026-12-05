// currentUser() is wrapped in React cache(): one Auth server check per server render, never shared between requests.
// The real lib/supabase/server.ts is replaced by a stub in every other test, so this runs it in a child process
// under the react-server condition with Next's own Flight renderer (see current-user-cache.probe.mjs).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import test from "node:test";

test("currentUser: one getUser per render, shared by layout and page, never across concurrent requests", () => {
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_ENV: "production", NEXT_PUBLIC_SUPABASE_URL: "https://test.supabase.invalid", NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_test" };
  const raw = execFileSync(process.execPath, ["--conditions=react-server", path.resolve("tests/current-user-cache.probe.mjs")], { env: env as NodeJS.ProcessEnv, encoding: "utf8" });
  const r = JSON.parse(raw.trim().split("\n").at(-1)!);

  // Each request sees only its own identity, in every component that asked.
  assert.deepEqual(r.renders, [
    ["layout:user-a", "page:user-a", "sidebar:user-a"],
    ["layout:user-b", "page:user-b", "sidebar:user-b"],
    ["layout:null", "page:null", "sidebar:null"],
    ["layout:user-a", "page:user-a", "sidebar:user-a"],
  ]);
  // Three callers per render, one Auth server check per render (the two user-a requests are not merged).
  assert.deepEqual([...r.calls].sort(), ["none", "user-a", "user-a", "user-b"]);
  // Outside a render pass (route handlers, server actions) nothing is memoized.
  assert.equal(r.outsideRenderCalls, 2);
});

// The worker and queue must load in plain Node (a standalone background function), without tests/setup.mjs's hooks.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { test } from "node:test";

// Child process: imports `target` with no test hooks and prints every module URL it resolved.
const probe = `
import { registerHooks } from "node:module";
const seen = [];
registerHooks({ resolve(s, c, n) { const r = n(s, c); seen.push(r.url); return r; } });
try { const m = await import(process.argv[1]); console.log(JSON.stringify({ ok: true, exports: Object.keys(m), seen })); }
catch (e) { console.log(JSON.stringify({ ok: false, error: String(e?.message ?? e), seen })); }`;

function load(target: string, conditions: string[] = []) {
  const url = new URL(`../lib/${target}`, import.meta.url).href;
  const env = { ...process.env, DATA_STORE: "", NODE_OPTIONS: "" }; // json store; no inherited --import of setup.mjs
  const out = execFileSync(process.execPath, [...conditions.map((c) => `--conditions=${c}`), "--input-type=module", "-e", probe, url], { env, encoding: "utf8" });
  return JSON.parse(out.trim().split("\n").at(-1)!) as { ok: boolean; exports?: string[]; error?: string; seen: string[] };
}
const nextModules = (seen: string[]) => seen.filter((u) => /\/node_modules\/(next|@next|react|react-dom)\//.test(u));

test("the worker loads in plain Node under the react-server condition, with no Next.js in its graph", () => {
  const r = load("worker.ts", ["react-server"]);
  assert.ok(r.ok, r.error);
  assert.ok(r.exports!.includes("runWorker"));
  assert.deepEqual(nextModules(r.seen), []);
  assert.ok(r.seen.some((u) => u.endsWith("/server-only/empty.js")), "server-only resolves to its no-op build");
  assert.ok(!r.seen.some((u) => u.endsWith("/lib/jobs.ts")), "the Next.js adapter (after()) stays out");
});

test("the queue module loads in plain Node with no conditions and no Next.js or server-only", () => {
  const r = load("queue.ts");
  assert.ok(r.ok, r.error);
  assert.ok(r.exports!.includes("createJobQueue"));
  assert.deepEqual(nextModules(r.seen), []);
  assert.ok(!r.seen.some((u) => u.includes("/server-only/")));
});

test("server-only still guards the worker and the Next.js adapter outside a server build", () => {
  for (const target of ["worker.ts", "supabase/admin.ts"]) {
    const r = load(target);
    assert.equal(r.ok, false, `${target} must not load without the react-server condition`);
    assert.match(r.error!, /Client Component/);
  }
  assert.equal(load("jobs.ts", ["react-server"]).ok, false, "the after() adapter needs Next.js; it is never a standalone entry");
  for (const f of ["worker.ts", "jobs.ts", "files.ts", "storage.ts", "supabase/admin.ts", "supabase/server.ts"])
    assert.match(fs.readFileSync(new URL(`../lib/${f}`, import.meta.url), "utf8"), /^import "server-only";$/m, f);
});

test("lib/jobs.ts keeps re-exporting the queue", async () => {
  const [jobs, queue] = await Promise.all([import("../lib/jobs.ts"), import("../lib/queue.ts")]);
  assert.equal(jobs.createJobQueue, queue.createJobQueue);
});

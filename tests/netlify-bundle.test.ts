// The actual Netlify bundles: built with scripts/build-functions.mjs's exact options, inspected through esbuild's
// metafile and the output text, then loaded and invoked in a separate plain Node process (no test hooks, no
// conditions, no inherited secrets, fetch faked to an empty PostgREST reply so nothing leaves the machine).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";
import { build, type BuildOptions, type Metafile } from "esbuild";
import { options } from "../scripts/build-functions.mjs";

const out = fs.mkdtempSync(path.join(os.tmpdir(), "netlify-bundle-"));
after(() => fs.rmSync(out, { recursive: true, force: true }));
const SECRET = "bundle-test-secret-0123456789abcdef";
let meta: Metafile;
const bundle = (name: string) => path.join(out, `${name}.mjs`);
const inputsOf = (name: string) => Object.keys(Object.entries(meta.outputs).find(([f]) => f.endsWith(`${name}.mjs`))![1].inputs);

before(async () => {
  const o = options as BuildOptions & { entryPoints: Record<string, string> };
  // The two real entries, plus the extractor alone so the bundled PDF parser can be exercised on a real PDF.
  meta = (await build({ ...o, outdir: out, entryPoints: { ...o.entryPoints, "extract-probe": "lib/extract.ts" } })).metafile!;
});

test("the bundles hold no Next.js or React runtime, resolve server-only to its no-op build, and the dispatcher has no extraction code", () => {
  for (const name of ["extraction-worker", "extraction-dispatch"]) {
    const inputs = inputsOf(name);
    assert.deepEqual(inputs.filter((i) => /node_modules\/(next|@next|react|react-dom|scheduler)\//.test(i)), [], name);
    assert.ok(!inputs.some((i) => i === "lib/jobs.ts"), `${name}: the after() adapter stays out`);
    assert.ok(!inputs.some((i) => i.endsWith("server-only/index.js")), `${name}: never the throwing server-only`);
  }
  const worker = inputsOf("extraction-worker");
  // empty.js is zero bytes, so esbuild lists it among the build's inputs but under no output
  const all = Object.keys(meta.inputs).filter((i) => i.includes("node_modules/server-only/"));
  assert.deepEqual(all, ["node_modules/server-only/empty.js"], "server-only resolved, and only to its no-op build");
  assert.ok(worker.includes("lib/worker.ts") && worker.includes("lib/pipeline.ts") && worker.some((i) => i.includes("node_modules/unpdf/")));
  const dispatch = inputsOf("extraction-dispatch");
  assert.ok(!dispatch.some((i) => /lib\/(worker|pipeline|extract)\.ts$|node_modules\/unpdf\//.test(i)), "the dispatcher can't extract");
});

test("no env file, secret or inlined configuration value is in the bundles", () => {
  for (const name of ["extraction-worker", "extraction-dispatch"]) {
    assert.deepEqual(inputsOf(name).filter((i) => /(^|\/)\.env/.test(i)), [], name);
    const text = fs.readFileSync(bundle(name), "utf8");
    assert.ok(!text.includes(".env.local"), `${name}: the dev-only .env reader is compiled out`);
    for (const re of [/sb_secret_[A-Za-z0-9_-]{8,}/, /eyJ[A-Za-z0-9_-]{20,}\.eyJ[A-Za-z0-9_-]{20,}/, /AIza[0-9A-Za-z_-]{30,}/, /sk-or-[A-Za-z0-9-]{20,}/])
      assert.doesNotMatch(text, re, `${name}: ${re}`);
    for (const v of ["SUPABASE_SERVICE_ROLE_KEY", "EXTRACTION_WORKER_SECRET", "NEXT_PUBLIC_SUPABASE_URL"])
      assert.ok(text.includes(`process.env.${v}`), `${name}: ${v} is read at run time, not inlined`);
  }
});

// Runs in the child: no hooks, only the variables given. Secrets and config are set only after the first call.
const probe = `
const calls = [];
globalThis.fetch = async (input, init) => {
  calls.push(new URL(String(input)).pathname);
  return new Response("[]", { status: 200, headers: { "content-type": "application/json" } }); // empty queue / no rows
};
const [workerPath, dispatchPath, extractPath, pdfPath, secret] = process.argv.slice(1);
const r = { node: process.version };
const worker = (await import(workerPath)).default;
const req = (auth) => new Request("https://evil.example/worker/extraction", { method: "POST", headers: auth ? { authorization: auth } : {} });
r.noSecretConfigured = (await worker(req("Bearer " + secret))).status;
Object.assign(process.env, { EXTRACTION_WORKER_SECRET: secret, DATA_STORE: "supabase", SUPABASE_SERVICE_ROLE_KEY: "sb_secret_probe", NEXT_PUBLIC_SITE_URL: "https://site.invalid" });
r.wrong = (await worker(req("Bearer nope"))).status;
r.callsBeforeAuth = calls.length;
const ok = await worker(req("Bearer " + secret));
r.valid = [ok.status, await ok.json()];
const dispatch = (await import(dispatchPath)).default;
const d = await dispatch();
r.dispatch = [d.status, await d.json()];
r.calls = calls;
const { extractInvoice } = await import(extractPath);
const { readFileSync } = await import("node:fs");
const x = await extractInvoice(readFileSync(pdfPath));
r.extract = { extractor: x.extractor, hasInvoiceNumber: Boolean(x.invoice.invoiceNumber), items: x.invoice.lineItems.length };
console.log(JSON.stringify(r));`;

test("the worker and dispatcher bundles load and run in plain Node 24 with no Next.js, hooks or server-only failure", () => {
  // Deliberately no NODE_ENV: the bundle fixes production mode itself.
  const env: Record<string, string> = { NODE_OPTIONS: "", EXTRACTOR: "heuristic", NEXT_PUBLIC_SUPABASE_URL: "https://probe.supabase.invalid", NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_probe" };
  for (const k of ["PATH", "Path", "SystemRoot", "TEMP", "TMP"]) if (process.env[k]) env[k] = process.env[k]!; // OS basics only
  const args = [bundle("extraction-worker"), bundle("extraction-dispatch"), bundle("extract-probe")].map((f) => pathToFileURL(f).href);
  const raw = execFileSync(process.execPath, ["--input-type=module", "-e", probe, ...args, path.resolve("samples/sample-invoice.pdf"), SECRET], { env: env as NodeJS.ProcessEnv, encoding: "utf8", cwd: out });
  const r = JSON.parse(raw.trim().split("\n").at(-1)!);
  assert.match(r.node, /^v24\./);
  assert.equal(r.noSecretConfigured, 401, "no EXTRACTION_WORKER_SECRET in the environment: nothing authorizes");
  assert.equal(r.wrong, 401);
  assert.equal(r.callsBeforeAuth, 0, "no network before authorization");
  assert.deepEqual(r.valid, [200, { claimed: 0, outcomes: [], chained: 0 }], "empty queue through the bundled supabase-js");
  assert.deepEqual(r.dispatch, [200, { active: 0, due: 0, started: 0 }]);
  // One claim per job kind: invoices first, then bank statements.
  assert.deepEqual(r.calls.slice(0, 2), ["/rest/v1/rpc/claim_extraction_job", "/rest/v1/rpc/claim_extraction_job"]);
  // The dispatcher then runs the direct-upload cleanup (one RPC) and the retention sweep (one documents query); nothing to clean here.
  assert.ok(r.calls.slice(2).every((p: string) => ["/rest/v1/extraction_jobs", "/rest/v1/rpc/claim_upload_cleanup", "/rest/v1/documents"].includes(p)), r.calls.join(","));
  assert.equal(r.extract.extractor, "heuristic");
  assert.ok(r.extract.hasInvoiceNumber && r.extract.items > 0, "the bundled unpdf parsed a real PDF");
});

test("outside the scoped build, server-only still throws: the same worker bundled without react-server refuses to load", async () => {
  const o = options as BuildOptions;
  await build({ ...o, conditions: [], entryPoints: { "no-condition": "lib/worker.ts" }, outdir: out, metafile: false });
  const r = execFileSync(process.execPath, ["--input-type=module", "-e", `try { await import(process.argv[1]); console.log("loaded") } catch (e) { console.log(String(e.message)) }`, pathToFileURL(bundle("no-condition")).href], { env: { ...process.env, NODE_OPTIONS: "" }, encoding: "utf8" });
  assert.match(r, /Client Component/);
  assert.equal(fs.readFileSync("next.config.ts", "utf8").includes("react-server"), false, "the Next.js build config is untouched");
});

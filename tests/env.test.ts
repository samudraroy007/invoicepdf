// Production configuration check and the DATA_STORE default. No values are printed; fake settings only.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { assertProductionConfig, productionConfigProblems } from "../lib/env.ts";
import { localFiles, selectFiles } from "../lib/files.ts";
import { selectRepo } from "../lib/repo/index.ts";
import { jsonRepo } from "../lib/repo/json.ts";

const saved = { ...process.env };
afterEach(() => void (process.env = { ...saved }));

const OK = { dataStore: "supabase", serviceKey: "sb_secret_FAKE", workerSecret: "w".repeat(32), siteUrl: "https://app.example.com", supabaseUrl: "https://x.supabase.co", supabaseKey: "sb_publishable_x" };

test("a complete production configuration has no problems", () => {
  assert.deepEqual(productionConfigProblems(OK), []);
  assert.deepEqual(productionConfigProblems({ ...OK, dataStore: "json", serviceKey: undefined }), [], "json only when chosen explicitly");
  assert.deepEqual(productionConfigProblems({ ...OK, siteUrl: "http://localhost:3000" }), [], "a local production run");
});

test("each missing or unsafe setting is named, never its value", () => {
  const cases: [Partial<typeof OK>, RegExp][] = [
    [{ dataStore: undefined }, /DATA_STORE/],
    [{ dataStore: "postgres" }, /DATA_STORE/],
    [{ serviceKey: " " }, /SUPABASE_SERVICE_ROLE_KEY/],
    [{ workerSecret: undefined }, /EXTRACTION_WORKER_SECRET/],
    [{ workerSecret: "short" }, /EXTRACTION_WORKER_SECRET/],
    [{ supabaseUrl: "" }, /NEXT_PUBLIC_SUPABASE_URL/],
    [{ supabaseKey: "" }, /PUBLISHABLE_KEY/],
    [{ siteUrl: undefined }, /NEXT_PUBLIC_SITE_URL/],
    [{ siteUrl: "http://app.example.com" }, /NEXT_PUBLIC_SITE_URL/],
  ];
  for (const [change, re] of cases) {
    const problems = productionConfigProblems({ ...OK, ...change });
    assert.equal(problems.length, 1, JSON.stringify(change));
    assert.match(problems[0], re);
    assert.doesNotMatch(problems[0], /sb_secret_FAKE|example\.com|postgres/);
  }
});

test("outside production the check never blocks start-up", () => {
  Object.assign(process.env, { NODE_ENV: "development" });
  delete process.env.DATA_STORE;
  assert.doesNotThrow(assertProductionConfig);
});

test("in production an unset DATA_STORE fails instead of silently using the JSON store", () => {
  delete process.env.DATA_STORE;
  Object.assign(process.env, { NODE_ENV: "production" });
  assert.throws(() => selectRepo(), /DATA_STORE must be/);
  assert.throws(() => selectFiles(), /DATA_STORE must be/);
  assert.throws(assertProductionConfig, /DATA_STORE/);
  assert.equal(selectRepo("json"), jsonRepo, "an explicit choice is still honoured");
  Object.assign(process.env, { NODE_ENV: "test" });
  assert.equal(selectRepo(), jsonRepo);
  assert.equal(selectFiles(), localFiles);
});

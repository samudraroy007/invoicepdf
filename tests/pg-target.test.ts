// The local-only guard for the real-PostgreSQL tests. Pure: no database, no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { assertServerIsTarget, parseTarget } from "./pg/target.ts";

const ok = "postgres://tester:pw%40x@127.0.0.1:54329/phaseb_test";

test("accepts exactly 127.0.0.1:54329/phaseb_test and decodes the credentials", () => {
  assert.deepEqual(parseTarget(ok), { host: "127.0.0.1", port: 54329, database: "phaseb_test", user: "tester", password: "pw@x" });
  assert.equal(parseTarget(ok.replace("postgres:", "postgresql:")).port, 54329);
});

test("refuses every other host, port, database, scheme and redirecting parameter", () => {
  for (const bad of [
    undefined, "", "not a url",
    "postgres://u:p@localhost:54329/phaseb_test", "postgres://u:p@[::1]:54329/phaseb_test", "postgres://u:p@127.0.0.2:54329/phaseb_test",
    "postgres://u:p@db.abcdefgh.supabase.co:5432/postgres", "postgres://u:p@127.0.0.1:5432/phaseb_test", "postgres://u:p@127.0.0.1/phaseb_test",
    "postgres://u:p@127.0.0.1:54329/postgres", "postgres://u:p@127.0.0.1:54329/phaseb_test2", "postgres://u:p@127.0.0.1:54329/",
    "postgres://u:p@127.0.0.1:54329/phaseb_test?host=db.example.com", "postgres://u:p@127.0.0.1:54329/phaseb_test?port=5432",
    "postgres://u:p@127.0.0.1:54329/phaseb_test?dbname=postgres", "postgres://u:p@127.0.0.1:54329/phaseb_test#x",
    "postgres://u:p@127.0.0.1:54329@evil.com:5432/phaseb_test",
    "postgres://u:p@127.0.0.1,db.example.com:54329/phaseb_test", "http://u:p@127.0.0.1:54329/phaseb_test", "postgres://127.0.0.1:54329/phaseb_test",
  ]) assert.throws(() => parseTarget(bad), /target refused/, String(bad));
});

test("errors never contain the URL or its credentials", () => {
  try {
    parseTarget("postgres://tester:s3cret@db.example.com:5432/postgres");
    assert.fail("should refuse");
  } catch (e) {
    assert.doesNotMatch((e as Error).message, /tester|s3cret|db\.example\.com/);
  }
});

test("the server's own report must also be the exact target", () => {
  assertServerIsTarget({ db: "phaseb_test", addr: "127.0.0.1", port: 54329 });
  assertServerIsTarget({ db: "phaseb_test", addr: null, port: "54329" });
  for (const r of [{ db: "postgres", addr: "127.0.0.1", port: 54329 }, { db: "phaseb_test", addr: "127.0.0.1", port: 5432 }, { db: "phaseb_test", addr: "10.0.0.5", port: 54329 }])
    assert.throws(() => assertServerIsTarget(r), /target refused/);
});

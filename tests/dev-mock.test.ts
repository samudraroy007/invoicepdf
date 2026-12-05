import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { assertMock, envFileNames, mockEnv } from "../scripts/dev-mock.mjs";

test("dev-mock blanks every env-file name and forces local-only settings", () => {
  const names = envFileNames("# c\nNEXT_PUBLIC_SUPABASE_URL=x\nexport CUSTOM_SECRET = y\nDATA_STORE=supabase\n");
  assert.deepEqual(names, ["NEXT_PUBLIC_SUPABASE_URL", "CUSTOM_SECRET", "DATA_STORE"]);
  const env = mockEnv({ NODE_ENV: "production", GEMINI_API_KEY: "k", PATH: "p" }, names, path.resolve("data/mock-browser"));
  assert.equal(env.CUSTOM_SECRET, "");
  assert.equal(env.GEMINI_API_KEY, "");
  assert.equal(env.DATA_STORE, "json");
  assert.equal(env.NODE_ENV, undefined);
  assert.equal(env.PATH, "p");
  assert.doesNotThrow(() => assertMock(env));
  assert.throws(() => assertMock({ ...env, NEXT_PUBLIC_SUPABASE_URL: "https://x.supabase.co" }), /NEXT_PUBLIC_SUPABASE_URL/);
  assert.throws(() => assertMock({ ...env, DATA_DIR: path.resolve("data") }), /DATA_DIR/);
});

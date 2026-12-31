// Local browser testing with no backend: `node scripts/dev-mock.mjs`. Runs `next dev` as the local single-user
// workspace (no Supabase auth, JSON store in data/mock-browser, heuristic extraction, no AI calls).
// Next.js never overwrites a variable already set in the shell, even to "", and hands the shell's original env to its
// dev-server child, so blanking a name here shadows its .env.local value in both processes.
// Only variable NAMES are read from the env files; values are never kept or printed.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const ENV_FILES = [".env", ".env.local", ".env.development", ".env.development.local"];
// Blanked even if no env file names them today.
const ALWAYS_BLANK = [
  "NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "NEXT_PUBLIC_SUPABASE_ANON_KEY", "SUPABASE_SERVICE_ROLE_KEY",
  "EXTRACTION_WORKER_SECRET", "NEXT_PUBLIC_SITE_URL", "GEMINI_API_KEY", "OPENROUTER_API_KEY", "OPENAI_API_KEY", "GEMINI_PAID_TIER", "ANTHROPIC_API_KEY",
];

export const envFileNames = (text) => [...text.matchAll(/^\s*(?:export\s+)?([\w.-]+)\s*[=:]/gm)].map((m) => m[1]);

/** The dev-server env: every env-file name blanked, then only local-only settings set. */
export function mockEnv(base, fileNames, dataDir) {
  const env = { ...base };
  for (const k of [...ALWAYS_BLANK, ...fileNames]) env[k] = "";
  Object.assign(env, { DATA_STORE: "json", EXTRACTOR: "heuristic", DATA_DIR: dataDir, NEXT_TELEMETRY_DISABLED: "1" });
  delete env.NODE_ENV; // next dev sets development; "production" would close the local workspace
  return env;
}

/** Throws unless nothing in env can reach Supabase or an AI provider. */
export function assertMock(env) {
  const bad = ALWAYS_BLANK.filter((k) => env[k] !== "");
  if (env.DATA_STORE !== "json") bad.push("DATA_STORE");
  if (env.EXTRACTOR !== "heuristic") bad.push("EXTRACTOR");
  if (!env.DATA_DIR || path.resolve(env.DATA_DIR) === path.join(ROOT, "data")) bad.push("DATA_DIR");
  if (bad.length) throw new Error(`Mock env unsafe, refusing to start: ${bad.join(", ")}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const names = ENV_FILES.flatMap((f) => {
    try { return envFileNames(fs.readFileSync(path.join(ROOT, f), "utf8")); } catch { return []; }
  });
  const env = mockEnv(process.env, names, path.join(ROOT, "data", "mock-browser"));
  assertMock(env);
  const port = process.env.PORT || "3010";
  console.log(`[dev-mock] local workspace, no Supabase, heuristic extraction, data in data/mock-browser, http://localhost:${port}`);
  const next = path.join(ROOT, "node_modules", "next", "dist", "bin", "next");
  spawn(process.execPath, [next, "dev", "--port", port], { cwd: ROOT, env, stdio: "inherit" }).on("exit", (c) => process.exit(c ?? 0));
}

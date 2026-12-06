// Loaded before every test file (npm test). Lets plain Node run the Next.js route handlers.
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

// Tests must never touch ./data or spend API credits.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pdf2xl-test-"));
process.env.DATA_DIR = dir;
process.env.EXTRACTOR = "heuristic";
// Accounts on, with the session supplied by tests/supabase-server-stub.mjs (default: one signed-in user, USER_A).
process.env.NEXT_PUBLIC_SUPABASE_URL = "https://test.supabase.invalid";
process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = "sb_publishable_test";
process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
// Never a real database or Supabase project: JSON backend, no service-role key, and no network at all
// (supabase-js and the AI SDKs all go through fetch; tests that need a reply install their own fake).
delete process.env.DATA_STORE;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;
globalThis.fetch = async (input) => {
  throw new Error(`Network access is blocked in tests (${new URL(input instanceof Request ? input.url : String(input)).host})`);
};

const root = pathToFileURL(process.cwd() + path.sep);
const stub = new URL("./next-server-stub.mjs", import.meta.url).href;
const sessionStub = new URL("./supabase-server-stub.mjs", import.meta.url).href;

registerHooks({
  resolve(spec, ctx, next) {
    if (spec === "next/server") return { url: stub, shortCircuit: true };
    if (spec === "server-only") return { url: new URL("node_modules/server-only/empty.js", root).href, shortCircuit: true }; // as under react-server
    if (spec === "next/navigation" || spec === "next/headers") spec += ".js"; // Next's packages have no "exports" map for plain Node
    let r;
    if (spec.startsWith("@/"))
      for (const ext of [".ts", ".tsx", "/index.ts"]) {
        const url = new URL(spec.slice(2) + ext, root);
        if (!r && fs.existsSync(url)) r = { url: url.href, shortCircuit: true };
      }
    r ??= next(spec, ctx);
    return r.url.endsWith("/lib/supabase/server.ts") ? { url: sessionStub, shortCircuit: true } : r;
  },
});

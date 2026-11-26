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

const root = pathToFileURL(process.cwd() + path.sep);
const stub = new URL("./next-server-stub.mjs", import.meta.url).href;
const sessionStub = new URL("./supabase-server-stub.mjs", import.meta.url).href;

registerHooks({
  resolve(spec, ctx, next) {
    if (spec === "next/server") return { url: stub, shortCircuit: true };
    if (spec === "next/navigation") spec = "next/navigation.js"; // Next's packages have no "exports" map for plain Node
    let r;
    if (spec.startsWith("@/"))
      for (const ext of [".ts", ".tsx"]) {
        const url = new URL(spec.slice(2) + ext, root);
        if (fs.existsSync(url)) r = { url: url.href, shortCircuit: true };
      }
    r ??= next(spec, ctx);
    return r.url.endsWith("/lib/supabase/server.ts") ? { url: sessionStub, shortCircuit: true } : r;
  },
});

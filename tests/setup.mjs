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
process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));

const root = pathToFileURL(process.cwd() + path.sep);
const stub = new URL("./next-server-stub.mjs", import.meta.url).href;

registerHooks({
  resolve(spec, ctx, next) {
    if (spec === "next/server") return { url: stub, shortCircuit: true };
    if (spec.startsWith("@/"))
      for (const ext of [".ts", ".tsx"]) {
        const url = new URL(spec.slice(2) + ext, root);
        if (fs.existsSync(url)) return { url: url.href, shortCircuit: true };
      }
    return next(spec, ctx);
  },
});

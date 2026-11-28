// Pre-bundles the Netlify worker and dispatcher (netlify/*.ts) into self-contained files in netlify/build, which
// netlify/functions/*.mjs re-export. Netlify's own bundler can't set resolve conditions, so it's done here.
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

/** Shared with tests/netlify-bundle.test.ts, which builds and loads these exact bundles. */
export const options = {
  entryPoints: { "extraction-worker": "netlify/worker.ts", "extraction-dispatch": "netlify/dispatch.ts" },
  outdir: "netlify/build",
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  // Only these bundles: resolves "server-only" to its no-op build, as Next.js does for server code. The Next.js app is
  // not built by this script and keeps the default (throwing) resolution everywhere outside server code.
  conditions: ["react-server"],
  // Production code paths, fixed at bundle time: lib/extract.ts then never reads .env files and the defaults never fall
  // back to the local JSON store. No other value is inlined; every secret is read from process.env at run time.
  define: { "process.env.NODE_ENV": '"production"' },
  // Some CommonJS dependencies call require() for Node built-ins; ESM output needs a real require for that.
  banner: { js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);' },
  legalComments: "none",
  metafile: true,
  logLevel: "warning",
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await build(options);
  for (const [file, out] of Object.entries(result.metafile.outputs)) console.log(`${file}  ${(out.bytes / 1024).toFixed(0)} KiB`);
}

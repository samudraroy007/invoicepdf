// Netlify build guard (first step of [build] command). Refuses to build from a directory holding local private files:
// @netlify/plugin-nextjs copies .env, .env.local, .env.production and .env.production.local into the server handler
// unconditionally, and no included_files or tracing exclusion can stop that. Git-based builds never have these files.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** Names (never contents) of private local files in `dir` that must not be in a build context. */
export function privateFiles(dir) {
  return fs.readdirSync(dir).filter((f) => f === "data" || f === "backups" || (f.startsWith(".env") && f !== ".env.example"));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const found = privateFiles(process.cwd());
  if (found.length) {
    console.error(`Refusing to build: private local files in the build directory (${found.join(", ")}).`);
    console.error(`They would be packaged into the Netlify functions. Build from a clean Git checkout; see docs/netlify.md.`);
    process.exit(1);
  }
  console.log(`Build context clean: no data/, backups/ or .env files (${path.basename(process.cwd())}).`);
}

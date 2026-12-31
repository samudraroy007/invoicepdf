// Scans built Netlify function ZIPs (default: .netlify/functions/*.zip, after `netlify build`) for private local files
// and secrets. Prints only the ZIP, the entry name and the rule that matched, never a matched value. Exit 1 on any hit.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import JSZip from "jszip";

const PATH_RULES = [
  ["env file", /(^|\/)\.env[^/]*$/],
  ["data/db.json", /(^|\/)data\/db\.json$/],
  ["data/uploads", /(^|\/)data\/uploads\//],
  ["backups", /(^|\/)backups\//],
];
const SECRET_NAMES = "SUPABASE_SERVICE_ROLE_KEY|SUPABASE_SECRET_KEY|EXTRACTION_WORKER_SECRET|GEMINI_API_KEY|OPENROUTER_API_KEY|ANTHROPIC_API_KEY|OPENAI_API_KEY";
const CONTENT_RULES = [
  ["env-style secret assignment", new RegExp(`(^|[\\s"'])(${SECRET_NAMES})\\s*=\\s*["']?[^\\s"'\`$]`, "m")],
  ["Supabase secret key", /sb_secret_[A-Za-z0-9_-]{16,}/],
  ["Gemini API key", /AIza[0-9A-Za-z_-]{35}/],
  ["OpenRouter API key", /sk-or-v1-[0-9a-f]{20,}/],
];
const JWT = /eyJ[A-Za-z0-9_-]{8,}\.(eyJ[A-Za-z0-9_-]{8,})\.[A-Za-z0-9_-]{8,}/g;

/** [{ entry, rule }] for every private path or secret in a ZIP buffer. */
export async function findLeaks(buf) {
  const zip = await JSZip.loadAsync(buf);
  const leaks = [];
  for (const f of Object.values(zip.files)) {
    if (f.dir) continue;
    const entry = f.name.replaceAll("\\", "/");
    for (const [rule, re] of PATH_RULES) if (re.test(entry)) leaks.push({ entry, rule });
    const text = Buffer.from(await f.async("uint8array")).toString("latin1");
    for (const [rule, re] of CONTENT_RULES) if (re.test(text)) leaks.push({ entry, rule });
    for (const [, payload] of text.matchAll(JWT)) {
      try {
        if (JSON.parse(Buffer.from(payload, "base64url").toString()).role === "service_role") {
          leaks.push({ entry, rule: "Supabase service_role JWT" });
          break;
        }
      } catch { /* not a JWT */ }
    }
  }
  return leaks;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = ".netlify/functions";
  const zips = process.argv.slice(2).length ? process.argv.slice(2)
    : fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".zip")).map((f) => path.join(dir, f)) : [];
  if (!zips.length) { console.error("No ZIPs to check; run `netlify build --offline` first."); process.exit(1); }
  let bad = 0;
  for (const z of zips) {
    const buf = fs.readFileSync(z);
    const leaks = await findLeaks(buf);
    const entries = Object.keys((await JSZip.loadAsync(buf)).files).length;
    console.log(`${leaks.length ? "LEAK " : "clean"} ${path.basename(z)} (${entries} entries)`);
    for (const l of leaks) console.log(`      ${l.rule}: ${l.entry.replace(/((?:uploads|backups)\/).+$/, "$1…")}`);
    bad += leaks.length;
  }
  process.exit(bad ? 1 : 0);
}

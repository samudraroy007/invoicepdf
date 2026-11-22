// Copies the local store (db.json + uploads) to backups/data-<timestamp>/ with a SHA-256 manifest,
// then re-reads every copy and verifies it. Never overwrites or deletes anything.
// Run: npm run backup
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const src = path.resolve(process.env.DATA_DIR ?? "data");
const dest = path.resolve("backups", `data-${new Date().toISOString().replace(/[:.]/g, "-")}`);
const sha = (f) => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");

if (!fs.existsSync(src)) throw new Error(`No data folder at ${src}`);
JSON.parse(fs.readFileSync(path.join(src, "db.json"), "utf8")); // refuse to back up a corrupt store silently

fs.cpSync(src, dest, { recursive: true, errorOnExist: true, force: false });

const files = fs.readdirSync(src, { recursive: true }).filter((f) => fs.statSync(path.join(src, f)).isFile());
const manifest = files.map((f) => ({ file: f.replaceAll("\\", "/"), bytes: fs.statSync(path.join(src, f)).size, sha256: sha(path.join(src, f)) }));
for (const m of manifest)
  if (sha(path.join(dest, m.file)) !== m.sha256) throw new Error(`Backup verification failed for ${m.file}`);

fs.writeFileSync(path.join(dest, "manifest.json"), JSON.stringify({ source: src, createdAt: new Date().toISOString(), files: manifest }, null, 2));
console.log(`Backed up ${manifest.length} files to ${dest} (verified)`);

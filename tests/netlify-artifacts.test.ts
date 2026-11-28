// Packaging leak checks. The scanner and the build guard are tested on synthetic inputs (fake values only); any real
// Netlify ZIPs present in .netlify/functions (after `netlify build --offline`) must come out clean.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import JSZip from "jszip";
import { privateFiles } from "../scripts/check-build-context.mjs";
import { findLeaks } from "../scripts/check-netlify-artifacts.mjs";

const zipOf = (files: Record<string, string>) => {
  const z = new JSZip();
  for (const [name, body] of Object.entries(files)) z.file(name, body);
  return z.generateAsync({ type: "nodebuffer" });
};
const rulesOf = async (files: Record<string, string>) => (await findLeaks(await zipOf(files))).map((l) => l.rule);
const jwt = (payload: object) => ["eyJhbGciOiJIUzI1NiJ9", Buffer.from(JSON.stringify(payload)).toString("base64url"), "c2lnbmF0dXJlLWZha2U"].join(".");

test("the scanner flags every private path", async () => {
  for (const [entry, rule] of [
    [".env", "env file"], [".env.local", "env file"], ["app/.env.production.local", "env file"],
    ["data/db.json", "data/db.json"], ["data/uploads/u1/inv.pdf", "data/uploads"], ["backups/data-x/db.json", "backups"],
  ]) assert.ok((await rulesOf({ [entry]: "x" })).includes(rule), entry);
});

test("the scanner flags secrets in any file, and not ordinary code", async () => {
  const fake = "f".repeat(40);
  for (const [body, rule] of [
    [`EXTRACTION_WORKER_SECRET=${fake}`, "env-style secret assignment"],
    [`SUPABASE_SERVICE_ROLE_KEY="${fake}"`, "env-style secret assignment"],
    [`k="sb_secret_${fake}"`, "Supabase secret key"],
    [`k="AIza${"A".repeat(35)}"`, "Gemini API key"],
    [`k="sk-or-v1-${"0".repeat(64)}"`, "OpenRouter API key"],
    [`k="${jwt({ role: "service_role" })}"`, "Supabase service_role JWT"],
  ]) assert.deepEqual(await rulesOf({ "chunk.js": body }), [rule], rule);
  const ok = 'const k = process.env.SUPABASE_SERVICE_ROLE_KEY, s = process.env.EXTRACTION_WORKER_SECRET; const p = "sb_publishable_x";';
  assert.deepEqual(await rulesOf({ "server.js": ok, "anon.js": jwt({ role: "anon" }), "lib/data.js": "x" }), []);
});

test("the build guard names data/, backups/ and .env files, and allows .env.example", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "build-context-"));
  try {
    fs.writeFileSync(path.join(dir, ".env.example"), "");
    fs.writeFileSync(path.join(dir, "package.json"), "{}");
    assert.deepEqual(privateFiles(dir), []);
    fs.mkdirSync(path.join(dir, "data"));
    fs.mkdirSync(path.join(dir, "backups"));
    fs.writeFileSync(path.join(dir, ".env.local"), "");
    fs.writeFileSync(path.join(dir, ".env"), "");
    assert.deepEqual(privateFiles(dir).sort(), [".env", ".env.local", "backups", "data"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const built = ".netlify/functions";
const zips = fs.existsSync(built) ? fs.readdirSync(built).filter((f) => f.endsWith(".zip")) : [];
test("every built Netlify ZIP is clean", { skip: zips.length ? false : "no .netlify/functions ZIPs; run `netlify build --offline`" }, async () => {
  for (const z of zips) assert.deepEqual(await findLeaks(fs.readFileSync(path.join(built, z))), [], z);
});

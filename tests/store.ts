// Test-only raw access to the JSON store file in the throwaway DATA_DIR (tests/setup.mjs): for seeding, resetting and
// inspecting across owners. The app itself only goes through lib/repo.
import fs from "node:fs";
import path from "node:path";
import type { Doc, ExportRecord } from "../lib/schema.ts";

export type Db = { documents: Doc[]; exports: ExportRecord[] };
export const DB_FILE = path.join(process.env.DATA_DIR!, "db.json");

export function readStore(): Db {
  return fs.existsSync(DB_FILE) ? JSON.parse(fs.readFileSync(DB_FILE, "utf8")) : { documents: [], exports: [] };
}

export function mutateStore<T>(fn: (db: Db) => T): T {
  const db = readStore();
  const result = fn(db);
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
  return result;
}

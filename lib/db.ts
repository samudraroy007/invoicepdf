import fs from "node:fs";
import path from "node:path";
import type { Doc, ExportRecord } from "./schema.ts";

// shortcut: single JSON file + local folder, fine for one server process; move to Postgres + object storage before multi-instance hosting.
const DATA_DIR = process.env.DATA_DIR ?? path.join(process.cwd(), "data");
const DB_FILE = path.join(DATA_DIR, "db.json");
const UPLOADS = path.join(DATA_DIR, "uploads");

type Db = { documents: Doc[]; exports: ExportRecord[] };

const ID_RE = /^[0-9a-f-]{36}$/;
export const isId = (id: string) => ID_RE.test(id);

// Files are named by generated UUID only, never by user input, so no path traversal.
export function pdfPath(id: string) {
  if (!isId(id)) throw new Error("bad id");
  return path.join(UPLOADS, `${id}.pdf`);
}

function load(): Db {
  try {
    return JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { documents: [], exports: [] };
    throw e; // corrupt file: refuse rather than overwrite it with an empty db
  }
}

function save(db: Db) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(DB_FILE + ".tmp", JSON.stringify(db, null, 2));
  fs.renameSync(DB_FILE + ".tmp", DB_FILE);
}

export const read = (): Db => load();

/** Sync read-modify-write: atomic within the Node event loop. */
export function mutate<T>(fn: (db: Db) => T): T {
  const db = load();
  const result = fn(db);
  save(db);
  return result;
}

export function savePdf(id: string, buf: Buffer) {
  fs.mkdirSync(UPLOADS, { recursive: true });
  fs.writeFileSync(pdfPath(id), buf);
}

export function deletePdf(id: string) {
  fs.rmSync(pdfPath(id), { force: true });
}

const STALE_MS = 15 * 60 * 1000;

/** The owner's documents newest first; jobs orphaned by a server restart become retryable failures. */
export function listDocuments(userId: string): Doc[] {
  return allDocuments().filter((d) => d.userId === userId);
}

/** One of the owner's documents. Someone else's id, a legacy unowned id or an unknown id all give undefined. */
export const getDocument = (userId: string, id: string) => (isId(id) ? listDocuments(userId).find((d) => d.id === id) : undefined);

export const listExports = (userId: string): ExportRecord[] => load().exports.filter((e) => e.userId === userId);

function allDocuments(): Doc[] {
  const now = Date.now();
  const db = load();
  const stale = db.documents.filter(
    (d) => (d.status === "processing" || d.status === "queued") && now - Date.parse(d.updatedAt) > STALE_MS,
  );
  if (stale.length) {
    return mutate((db) => {
      for (const d of db.documents)
        if (stale.some((s) => s.id === d.id)) Object.assign(d, { status: "failed", error: "Processing was interrupted. Click Reprocess to try again.", updatedAt: new Date().toISOString() });
      return sortDocs(db.documents);
    });
  }
  return sortDocs(db.documents);
}

const sortDocs = (docs: Doc[]) => [...docs].sort((a, b) => b.createdAt.localeCompare(a.createdAt));

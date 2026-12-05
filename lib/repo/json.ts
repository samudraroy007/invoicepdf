// The local JSON store (data/db.json), unchanged in format. Every method does its whole load-change-save with sync
// file calls and no await in between, so each one is atomic within the Node event loop, as before.
// shortcut: single JSON file, fine for one server process; replace with the Postgres repository before multi-instance hosting.
import fs from "node:fs";
import path from "node:path";
import { isId } from "../db.ts";
import { expiryFrom } from "../retention.ts";
import type { Doc, ExportRecord } from "../schema.ts";
import { RepoError } from "./errors.ts";
import type { Repo } from "./index.ts";

const DATA_DIR = process.env.DATA_DIR ?? path.join(process.cwd(), "data");
const DB_FILE = path.join(DATA_DIR, "db.json");
const STALE_MS = 15 * 60 * 1000;
const EXPORTS_PER_USER = 200;

type Db = { documents: Doc[]; exports: ExportRecord[] };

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

function mutate<T>(fn: (db: Db) => T): T {
  const db = load();
  const result = fn(db);
  if (result instanceof Promise) throw new Error("repository callbacks must be synchronous"); // an await would break atomicity
  save(db);
  return result;
}

const sortDocs = (docs: Doc[]) => [...docs].sort((a, b) => b.createdAt.localeCompare(a.createdAt));

function listDocuments(userId: string): Doc[] {
  const now = Date.now();
  // Only the owner's jobs are recovered: one account's request never changes another's documents.
  const isStale = (d: Doc) =>
    d.userId === userId && (d.status === "processing" || d.status === "queued") && now - Date.parse(d.updatedAt) > STALE_MS;
  let docs = load().documents;
  if (docs.some(isStale))
    docs = mutate((db) => {
      for (const d of db.documents)
        if (isStale(d)) Object.assign(d, { status: "failed", error: "Processing was interrupted. Click Reprocess to try again.", updatedAt: new Date().toISOString() });
      return db.documents;
    });
  return sortDocs(docs.filter((d) => d.userId === userId));
}

const requireOwner = (userId: string) => {
  if (!userId) throw new Error("owner required");
};

export const jsonRepo: Repo = {
  async listDocuments(userId) {
    return listDocuments(userId);
  },
  async listDocumentMeta(userId) {
    return listDocuments(userId).map(({ fileName, size, createdAt }) => ({ fileName, size, createdAt }));
  },
  async getDocument(userId, id) {
    return isId(id) ? listDocuments(userId).find((d) => d.id === id) : undefined;
  },
  async insertDocument(doc) {
    requireOwner(doc.userId);
    mutate((db) => {
      if (db.documents.some((d) => d.id === doc.id)) throw new Error("duplicate document id");
      db.documents.push({ ...doc, expiresAt: doc.expiresAt ?? expiryFrom() });
    });
  },
  async updateDocuments(userId, fn, lease) {
    requireOwner(userId);
    if (lease) throw new RepoError("config", "update_documents", undefined, "Extraction jobs need DATA_STORE=supabase."); // never an unfenced worker save
    return mutate((db) => fn(db.documents.filter((d) => d.userId === userId))); // same objects: in-place edits are saved
  },
  async updateDocumentsIn(userId, ids, fn, lease) {
    requireOwner(userId);
    if (lease) throw new RepoError("config", "update_documents", undefined, "Extraction jobs need DATA_STORE=supabase.");
    return mutate((db) => fn(db.documents.filter((d) => d.userId === userId && ids.includes(d.id))));
  },
  async listInvoiceSuppliers(userId) {
    return load().documents.filter((d) => d.userId === userId && d.invoice).map((d) => ({ id: d.id, supplierName: d.invoice!.supplierName }));
  },
  async listFlagging(userId, id) {
    return load().documents.filter((d) => d.userId === userId && d.issues.some((i) => i.relatedId === id)).map((d) => d.id);
  },
  async deleteDocuments(userId, ids, expiredBefore) {
    requireOwner(userId);
    return mutate((db) => {
      const due = (d: Doc) => !expiredBefore || (!!d.expiresAt && d.expiresAt < expiredBefore);
      const gone = db.documents.filter((d) => d.userId === userId && ids.includes(d.id) && due(d)).map((d) => d.id);
      db.documents = db.documents.filter((d) => !gone.includes(d.id));
      return gone;
    });
  },
  async extendDocuments(userId, ids, until) {
    requireOwner(userId);
    return mutate((db) => db.documents.filter((d) => d.userId === userId && ids.includes(d.id)).map((d) => ((d.expiresAt = until), d.id)));
  },
  async listExpired(before, limit) {
    let docs = load().documents;
    // Documents stored before retention existed get a full period from now, like the database migration gives them.
    if (docs.some((d) => !d.expiresAt)) docs = mutate((db) => (db.documents.forEach((d) => void (d.expiresAt ??= expiryFrom())), db.documents));
    return docs.filter((d) => d.userId && d.expiresAt! < before).slice(0, limit).map((d) => ({ userId: d.userId, id: d.id }));
  },
  async listExports(userId) {
    return load().exports.filter((e) => e.userId === userId);
  },
  async addExport(record) {
    requireOwner(record.userId);
    mutate((db) => {
      db.exports.unshift(record);
      // Trim only this owner's history to the newest 200; other owners' records are never touched.
      let n = 0;
      db.exports = db.exports.filter((e) => e.userId !== record.userId || ++n <= EXPORTS_PER_USER);
    });
  },
};

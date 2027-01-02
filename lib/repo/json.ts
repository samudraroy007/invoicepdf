// The local JSON store (data/db.json), unchanged in format. Every method does its whole load-change-save with sync
// file calls and no await in between, so each one is atomic within the Node event loop, as before.
// shortcut: single JSON file, fine for one server process; replace with the Postgres repository before multi-instance hosting.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isId } from "../db.ts";
import { expiryFrom } from "../retention.ts";
import { exportCheck, issueKind } from "../review.ts";
import { lastMonths, pagesThisMonth } from "../usage.ts";
import type { Client, Doc, ExportRecord, ExportTemplate } from "../schema.ts";
import { RepoError } from "./errors.ts";
import type { DocSearch, Repo } from "./index.ts";

const DATA_DIR = process.env.DATA_DIR ?? path.join(process.cwd(), "data");
const DB_FILE = path.join(DATA_DIR, "db.json");
const STALE_MS = 15 * 60 * 1000;
const EXPORTS_PER_USER = 200;

type Owned<T> = T & { userId: string };
// clients, templates and supplierAccounts were added later; older files don't have them.
type Db = { documents: Doc[]; exports: ExportRecord[]; clients?: Owned<Client>[]; templates?: Owned<ExportTemplate>[]; supplierAccounts?: { userId: string; key: string; account: string }[] };
const nameKey = (s: string) => s.trim().toLowerCase();
const byName = <T extends { name: string }>(list: T[]) => [...list].sort((a, b) => a.name.localeCompare(b.name));
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const strip = <T extends { userId: string }>({ userId, ...rest }: T) => rest;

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
  return sortDocs(docs.filter((d) => d.userId === userId && !d.kind));
}

/** What each sort compares; blank = last. Status: what needs the user first. */
const STATUS_ORDER = ["on_hold", "needs_review", "failed", "queued", "processing", "ready"];
const SORT_VALUE: Record<NonNullable<DocSearch["sort"]>, (d: Doc) => string | number | null | undefined> = {
  supplier: (d) => d.invoice?.supplierName?.toLowerCase(),
  number: (d) => d.invoice?.invoiceNumber?.toLowerCase(),
  date: (d) => d.invoice?.invoiceDate,
  uploaded: (d) => d.createdAt,
  deletes: (d) => d.expiresAt,
  status: (d) => STATUS_ORDER.indexOf(d.status),
  issues: (d) => d.invoice && d.issues.length,
  file: (d) => d.fileName.toLowerCase(),
  total: (d) => d.invoice?.total,
  activity: (d) => (["failed", "needs_review", "ready"].includes(d.status) ? d.updatedAt : d.createdAt),
};

const requireOwner = (userId: string) => {
  if (!userId) throw new Error("owner required");
};

export const jsonRepo: Repo = {
  async listDocuments(userId) {
    return listDocuments(userId);
  },
  // The same rules as search_documents and document_stats (supabase/migrations/20261228000000_document_search.sql, sorts in 20270101000000_document_sort.sql).
  async searchDocuments(userId, s) {
    const all = listDocuments(userId);
    const statuses: Record<string, number> = {};
    for (const d of all) statuses[d.status] = (statuses[d.status] ?? 0) + 1;
    const q = s.q?.toLowerCase();
    const hits = all.filter((d) =>
      (!s.statuses || s.statuses.includes(d.status)) &&
      (!s.client || (d.clientId ?? "none") === s.client) &&
      (!s.duplicates || d.issues.some((i) => issueKind(i) === "duplicate")) &&
      (!q || [d.fileName, d.invoice?.supplierName, d.invoice?.invoiceNumber, d.invoice?.customerName].some((v) => v?.toLowerCase().includes(q))));
    const value = SORT_VALUE[s.sort ?? "uploaded"];
    const up = s.dir === "asc" ? 1 : -1;
    hits.sort((a, b) => {
      const [x, y] = [value(a) ?? "", value(b) ?? ""];
      if (x === "" || y === "") return Number(x === "") - Number(y === "");
      return x < y ? -up : x > y ? up : 0;
    });
    const page = Math.min(Math.max(1, Math.ceil(hits.length / s.size)), Math.max(1, Math.trunc(s.page ?? 1) || 1));
    return { docs: hits.slice((page - 1) * s.size, page * s.size), total: hits.length, page, statuses };
  },
  async documentStats(userId, now = new Date()) {
    const docs = listDocuments(userId);
    const dated = docs.map((d) => d.invoice).filter((i) => i?.invoiceDate && i.total !== null).map((i) => i!);
    const uses = new Map<string, number>();
    for (const i of dated) if (i.currency) uses.set(i.currency, (uses.get(i.currency) ?? 0) + 1);
    const currency = [...uses].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null; // a tie goes to the newest upload's
    const months = lastMonths(now).map((key) => {
      const own = dated.filter((i) => i.invoiceDate!.startsWith(key) && i.currency === currency);
      return { key, total: own.reduce((n, i) => n + i.total!, 0), tax: own.reduce((n, i) => n + (i.taxAmount ?? 0), 0), count: own.length };
    }).filter((m) => m.count);
    return { pages: pagesThisMonth(docs, now), check: exportCheck(docs), currency, months };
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
    return mutate((db) => fn(db.documents.filter((d) => d.userId === userId && !d.kind))); // same objects: in-place edits are saved
  },
  async updateDocumentsIn(userId, ids, fn, lease) {
    requireOwner(userId);
    if (lease) throw new RepoError("config", "update_documents", undefined, "Extraction jobs need DATA_STORE=supabase.");
    return mutate((db) => fn(db.documents.filter((d) => d.userId === userId && !d.kind && ids.includes(d.id))));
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
    return docs.filter((d) => d.userId && d.expiresAt! < before).slice(0, limit).map((d) => ({ userId: d.userId, id: d.id, createdAt: d.createdAt }));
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
  async setDocumentsClient(userId, ids, clientId) {
    requireOwner(userId);
    return mutate((db) => {
      if (clientId && !db.clients?.some((c) => c.userId === userId && c.id === clientId)) throw new RepoError("not_found", "set_documents_client");
      return db.documents.filter((d) => d.userId === userId && ids.includes(d.id)).map((d) => ((d.clientId = clientId), d.id));
    });
  },
  async listClients(userId) {
    return byName((load().clients ?? []).filter((c) => c.userId === userId).map(strip));
  },
  async addClient(userId, name) {
    requireOwner(userId);
    return mutate((db) => {
      db.clients ??= [];
      if (db.clients.some((c) => c.userId === userId && nameKey(c.name) === nameKey(name))) throw new RepoError("conflict", "add_client");
      const c = { id: randomUUID(), name: name.trim(), userId };
      db.clients.push(c);
      return strip(c);
    });
  },
  async deleteClient(userId, id) {
    requireOwner(userId);
    mutate((db) => {
      db.clients = (db.clients ?? []).filter((c) => !(c.userId === userId && c.id === id));
      for (const d of db.documents) if (d.userId === userId && d.clientId === id) d.clientId = null;
    });
  },
  async listTemplates(userId) {
    return byName((load().templates ?? []).filter((t) => t.userId === userId).map(strip));
  },
  async saveTemplate(userId, t) {
    requireOwner(userId);
    return mutate((db) => {
      db.templates ??= [];
      if (t.id && !db.templates.some((x) => x.userId === userId && x.id === t.id)) throw new RepoError("not_found", "save_template");
      if (db.templates.some((x) => x.userId === userId && x.id !== t.id && nameKey(x.name) === nameKey(t.name))) throw new RepoError("conflict", "save_template");
      const saved = { id: t.id ?? randomUUID(), name: t.name.trim(), columns: t.columns, userId };
      db.templates = [...db.templates.filter((x) => x.id !== saved.id), saved];
      return strip(saved);
    });
  },
  async listSupplierAccounts(userId) {
    return new Map((load().supplierAccounts ?? []).filter((s) => s.userId === userId).map((s) => [s.key, s.account]));
  },
  async setSupplierAccount(userId, key, account) {
    requireOwner(userId);
    mutate((db) => {
      const others = (db.supplierAccounts ?? []).filter((s) => !(s.userId === userId && s.key === key));
      db.supplierAccounts = account ? [...others, { userId, key, account }] : others;
    });
  },
  async listStatements(userId) {
    return sortDocs(load().documents.filter((d) => d.userId === userId && d.kind === "bank_statement"));
  },
  async getStatement(userId, id) {
    return load().documents.find((d) => d.userId === userId && d.kind === "bank_statement" && d.id === id);
  },
  async updateStatement(userId, id, fn, lease) {
    requireOwner(userId);
    if (lease) throw new RepoError("config", "update_statement", undefined, "Extraction jobs need DATA_STORE=supabase.");
    return mutate((db) => {
      const d = db.documents.find((x) => x.userId === userId && x.kind === "bank_statement" && x.id === id);
      return d ? fn(d) : undefined;
    });
  },
  async deleteTemplate(userId, id) {
    requireOwner(userId);
    mutate((db) => void (db.templates = (db.templates ?? []).filter((t) => !(t.userId === userId && t.id === id))));
  },
};

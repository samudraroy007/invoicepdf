// Postgres repository over PostgREST with the server-only service-role client. NOT ACTIVE: lib/repo/index.ts selects it
// only for DATA_STORE=supabase. PDFs stay on local disk (lib/db.ts); only metadata lives here.
//
// Owner scoping: every query filters by user_id (service_role bypasses RLS, so these filters are the isolation).
// Owner and record ids must be lowercase UUIDs; LOCAL_OWNER and anything else is refused before any query.
//
// updateDocuments is optimistic, not one transaction: it reads the owner's documents with their versions, runs `fn`
// on copies, then saves each changed document on its own, in listing order (newest first, then id), with a version
// check. A conflict or missing document before anything was saved re-runs the whole read-fn-save (up to 3 times),
// so `fn` re-decides on fresh data and no concurrent change is overwritten. After one document was saved, a failure
// stops there and throws: earlier saves stay, later ones are not attempted (partial batch, by design).
// updateDocumentsIn is the same rounds over only the listed ids (every query restricted to them): single-document
// writes use it. The whole-history read (loadAll without ids) remains only for listDocuments (exports, API, account) and the
// bulk updateDocuments; the document list and dashboard use searchDocuments and documentStats, which filter in the database.
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Client, Doc, ExportFormat, ExportRecord, ExportTemplate } from "../schema.ts";
import { lastMonths } from "../usage.ts";
import { logRepoError, RepoError, toRepoError } from "./errors.ts";
import type { DocStats, Lease, Repo } from "./index.ts";
import { docToRows, iso, pgUuid, rowsToDoc, stripNul, wellFormed, type DocRows, type DocumentRow, type InvoiceRow, type LineItemRow } from "./mappers.ts";

const PAGE = 1000; // rows asked per request; paging continues until an empty page, so a lower server max-rows is safe
const STALE_MS = 15 * 60 * 1000;
const STALE_ERROR = "Processing was interrupted. Click Reprocess to try again.";
const EXPORTS_PER_USER = 200;
const ATTEMPTS = 3; // write path: read-fn-save rounds
const READ_ATTEMPTS = 5; // read path: re-reads while a concurrent save keeps changing a version
const READ_PAUSE_MS = 50; // times the attempt number, so a burst of saves (an extraction finishing) can pass
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const DELETE_CHUNK = 100; // ids per request, keeps the PostgREST URL short
const UNKNOWN_STATE = "The document was stored, but whether its invoice data was saved is unknown. Reload to check.";

type Res<T> = { data: T | null; error: unknown };
type Row = { id: string };
type ExportRow = { id: string; user_id: string; format: ExportFormat; document_ids: string[]; created_at: string };
// Filter builders are typed loosely here: without generated Database types supabase-js rows are untyped anyway.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Q = any;

async function run<T>(op: string, q: PromiseLike<Res<T>>): Promise<T> {
  let r: Res<T>;
  try {
    r = await q;
  } catch (e) {
    throw toRepoError(op, e);
  }
  if (r.error) throw toRepoError(op, r.error); // only the SQLSTATE survives; database text is dropped
  return r.data as T;
}

function uuid(op: string, id: unknown): string {
  try {
    return pgUuid(id);
  } catch {
    throw new RepoError("validation", op);
  }
}

function rows(op: string, doc: Doc): DocRows {
  try {
    return docToRows(doc);
  } catch {
    throw new RepoError("validation", op);
  }
}

/** For select(): each page then says how many rows are left, so all() needs no extra request to find the end. */
const COUNT = { count: "exact" } as const;

/** All rows of a query, by keyset on id (stable while rows are inserted or deleted, unlike offsets). Select with COUNT. */
async function all<T extends Row>(op: string, query: () => Q): Promise<T[]> {
  const out: T[] = [];
  for (let after: string | null = null; ; ) {
    let q = query();
    if (after) q = q.gt("id", after);
    let left = Infinity; // rows from `after` on, this page included
    const page: T[] = (await run<T[]>(op, q.order("id").limit(PAGE).then((r: Res<T[]> & { count?: number | null }) => { left = r.count ?? Infinity; return r; }))) ?? [];
    out.push(...page);
    if (!page.length || page.length >= left) return out;
    after = page[page.length - 1].id;
  }
}

/** all() with `col` restricted to `list`, a chunk per request (short URLs); without a list, all() unrestricted. */
async function allIn<T extends Row>(op: string, query: () => Q, col: string, list?: string[]): Promise<T[]> {
  if (!list) return all<T>(op, query);
  const out: T[] = [];
  for (let i = 0; i < list.length; i += DELETE_CHUNK) out.push(...(await all<T>(op, () => query().in(col, list.slice(i, i + DELETE_CHUNK)))));
  return out;
}

/** Distinct ids that are canonical lowercase UUIDs; anything else can't be a stored id and is dropped. */
const validIds = (ids: string[]) => [...new Set(ids)].filter((id) => { try { return pgUuid(id) === id; } catch { return false; } });

type Loaded = { doc: Doc; version: number };

/** Rows -> Docs. Rows are joined by id only within the owner's own rows; an invoice or line item left over from a
 * concurrent change (no matching document / invoice) is ignored, never attached elsewhere. */
function assemble(op: string, docs: DocumentRow[], invoices: InvoiceRow[], items: (LineItemRow & Row)[]): Loaded[] {
  const invByDoc = new Map(invoices.map((i) => [i.document_id, i]));
  const itemsByInv = new Map<string, LineItemRow[]>();
  for (const li of items) itemsByInv.set(li.invoice_id!, [...(itemsByInv.get(li.invoice_id!) ?? []), li]);
  try {
    return docs
      .map((d) => {
        const inv = invByDoc.get(d.id) ?? null;
        return { doc: rowsToDoc(d, inv, inv ? (itemsByInv.get(inv.id!) ?? []) : []), version: Number(d.version) };
      })
      .sort((a, b) => b.doc.createdAt.localeCompare(a.doc.createdAt) || b.doc.id.localeCompare(a.doc.id));
  } catch {
    throw new RepoError("unavailable", op); // inconsistent rows: refuse rather than return a mixed document
  }
}

export function createSupabaseRepo(client: () => SupabaseClient): Repo {
  const db = () => client();
  const documents = (u: string) => db().from("documents").select("*", COUNT).eq("user_id", u).eq("kind", "invoice");

  /** The documents', invoices' and line items' queries (and their pages) are separate statements. Every save bumps the
   * document's version in the same transaction, so unchanged versions afterwards mean no save landed in between;
   * otherwise read again rather than return an invoice mixed from two saves. */
  const unchanged = (read: DocumentRow[], now: (Row & { version: number | string })[]) => {
    const v = new Map(now.map((r) => [r.id, Number(r.version)]));
    return read.every((d) => v.get(d.id) === Number(d.version));
  };

  /** The owner's documents, or with `ids` only those among them: every query is then restricted to them too. */
  async function loadAll(op: string, u: string, ids?: string[]): Promise<Loaded[]> {
    for (let attempt = 1; ; attempt++) {
      const docs = await allIn<DocumentRow>(op, () => documents(u), "id", ids);
      if (!docs.length) return [];
      const found = ids && docs.map((d) => d.id);
      const invoicesRead = allIn<InvoiceRow & Row>(op, () => db().from("invoices").select("*", COUNT).eq("user_id", u), "document_id", found);
      const itemsOf = (list?: string[]) => allIn<LineItemRow & Row>(op, () => db().from("invoice_line_items").select("*", COUNT).eq("user_id", u), "invoice_id", list);
      // Both between the two version reads; only the restricted read has to wait for the invoices' ids.
      const [invoices, items] = await Promise.all([invoicesRead, ids ? invoicesRead.then((list) => itemsOf(list.map((i) => i.id!))) : itemsOf()]);
      const now = await allIn<Row & { version: number }>(op, () => db().from("documents").select("id,version", COUNT).eq("user_id", u).eq("kind", "invoice"), "id", found);
      if (unchanged(docs, now)) return assemble(op, docs, invoices, items);
      if (attempt >= READ_ATTEMPTS) throw new RepoError("conflict", op); // never a torn snapshot, even to avoid this
      await pause(READ_PAUSE_MS * attempt);
    }
  }

  /**
   * The owner's orphaned documents (queued/processing for 15 minutes with no live extraction job: an upload whose
   * enqueue never happened, or work from before the queue) become retryable failures. A document with a queued or
   * running job is the queue's to finish or fail, however old (the trigger sets updated_at and bumps version).
   */
  async function recoverStale(op: string, u: string): Promise<boolean> {
    // shortcut: cutoff uses this server's clock, not the database's; fine while clocks agree to well under 15 minutes.
    const cutoff = new Date(Date.now() - STALE_MS).toISOString();
    const stale = await all<Row>(op, () => db().from("documents").select("id", COUNT)
      .eq("user_id", u).eq("kind", "invoice").in("status", ["processing", "queued"]).lt("updated_at", cutoff));
    if (!stale.length) return false;
    const live = new Set((await all<Row & { document_id: string }>(op, () => db().from("extraction_jobs").select("id,document_id", COUNT)
      .eq("user_id", u).in("status", ["queued", "running"]))).map((j) => j.document_id));
    // A job can't appear for these meanwhile: reprocess refuses queued/processing documents, and the conditions below
    // skip any document a claim or retry touched since (both bump updated_at).
    const orphans = stale.map((d) => d.id).filter((id) => !live.has(id));
    for (let i = 0; i < orphans.length; i += DELETE_CHUNK)
      await run(op, db().from("documents").update({ status: "failed", error: STALE_ERROR })
        .eq("user_id", u).eq("kind", "invoice").in("id", orphans.slice(i, i + DELETE_CHUNK))
        .in("status", ["processing", "queued"]).lt("updated_at", cutoff));
    return orphans.length > 0;
  }

  /** `read` with orphans recovered. Both start together to save a round trip; orphans are rare, and then it reads again. */
  async function readRecovered<T>(op: string, u: string, read: () => Promise<T>): Promise<T> {
    const [changed, result] = await Promise.all([recoverStale(op, u), read()]);
    return changed ? read() : result;
  }

  /**
   * Saves one changed document with a version check. Throws RepoError not_found / conflict. The leased document is
   * always written, through complete_extraction_job (fenced by the lease; finishes the job); "lease_lost" if not held.
   */
  async function save(op: string, u: string, before: DocRows, after: DocRows, version: number, lease?: Lease) {
    const fixed = (r: DocumentRow) => [r.id, r.user_id, r.kind, r.file_name, r.storage_path, r.size_bytes, r.pages, r.created_at];
    const state = ({ status, extractor, error, issues, quality, updated_at }: DocumentRow) => ({ status, extractor, error, issues, quality, updated_at });
    const json = JSON.stringify;
    // Name, size, pages, owner and created_at are set once on upload; the database API has no way to change them.
    if (json(fixed(after.document)) !== json(fixed(before.document))) throw new RepoError("validation", op);
    const d = after.document;
    const leased = lease?.documentId === d.id;
    const invoiceChanged = json([after.invoice, after.lineItems]) !== json([before.invoice, before.lineItems]);
    if (!leased && !invoiceChanged && json(state(after.document)) === json(state(before.document))) return false;

    if (leased || invoiceChanged) {
      const args = {
        p_user_id: u, p_document_id: d.id, p_expected_version: version,
        p_status: d.status, p_extractor: d.extractor, p_error: d.error, p_issues: d.issues, p_quality: d.quality,
        p_invoice: after.invoice, p_line_items: after.lineItems,
      };
      const data = await run<unknown>(op, leased
        ? db().rpc("complete_extraction_job", { p_job_id: lease!.jobId, p_worker: lease!.worker, p_attempt: lease!.attempt, ...args })
        : db().rpc("save_document_state", args));
      const outcome = (Array.isArray(data) ? data[0] : data as { outcome?: string } | null)?.outcome;
      if (outcome === "saved") return true;
      if (outcome === "not_found") throw new RepoError("not_found", op);
      if (outcome === "version_conflict") throw new RepoError("conflict", op);
      if (outcome === "lease_lost" || outcome === "document_changed") throw new RepoError("lease_lost", op); // changed: the job was cancelled
      throw new RepoError("unavailable", op);
    }

    // Document-only change: invoice, line items and review are untouched, so a conditional update is enough.
    const updated = await run<Row[]>(op, db().from("documents")
      .update({ status: d.status, extractor: d.extractor, error: d.error, issues: d.issues, quality: d.quality })
      .eq("user_id", u).eq("id", d.id).eq("version", version).select("id"));
    if (updated?.length) return true;
    const exists = await run<Row[]>(op, db().from("documents").select("id").eq("user_id", u).eq("id", d.id).limit(1));
    throw new RepoError(exists?.length ? "conflict" : "not_found", op);
  }

  /** updateDocuments' read-fn-save rounds (see the header), over the owner's documents or only those among `ids`. */
  async function update<T>(op: string, userId: string, fn: (docs: Doc[]) => T, lease?: Lease, ids?: string[]): Promise<T> {
    const u = uuid(op, userId);
    for (let attempt = 1; ; attempt++) {
      const loaded = await loadAll(op, u, ids);
      const copies = loaded.map((l) => structuredClone(l.doc));
      const result = fn([...copies]);
      if (result instanceof Promise) throw new Error("repository callbacks must be synchronous");
      let saved = 0;
      try {
        for (const [i, l] of loaded.entries()) if (await save(op, u, rows(op, l.doc), rows(op, copies[i]), l.version, lease)) saved++;
        return result;
      } catch (e) {
        const retry = e instanceof RepoError && (e.code === "conflict" || e.code === "not_found");
        if (!retry || saved > 0 || attempt >= ATTEMPTS) throw e;
      }
    }
  }

  async function listExportRows(op: string, u: string) {
    const list = await all<ExportRow>(op, () => db().from("exports").select("*", COUNT).eq("user_id", u));
    const t = (r: ExportRow) => new Date(r.created_at).getTime();
    return list.sort((a, b) => t(b) - t(a) || b.id.localeCompare(a.id)); // newest first; ties by id, deterministic
  }

  return {
    async listDocuments(userId) {
      const op = "list_documents";
      const u = uuid(op, userId);
      return (await readRecovered(op, u, () => loadAll(op, u))).map((l) => l.doc);
    },

    async searchDocuments(userId, s) {
      const op = "search_documents";
      const u = uuid(op, userId);
      const r = await readRecovered(op, u, () => run<{ total: number; page: number; ids: string[]; statuses: Record<string, number> }>(op, db().rpc("search_documents", {
        p_user_id: u, p_statuses: s.statuses ?? null, p_duplicates: s.duplicates ?? false, p_client: s.client || null,
        p_q: (s.q && stripNul(wellFormed(s.q)).toLowerCase()) || null, p_sort: (s.sort ?? "uploaded") + (s.dir === "asc" ? "_asc" : ""),
        p_page: Math.min(1_000_000, Math.max(1, Math.trunc(s.page ?? 1) || 1)), p_size: s.size,
      })));
      const loaded = r.ids.length ? await loadAll(op, u, r.ids) : [];
      const byId = new Map(loaded.map((l) => [l.doc.id, l.doc]));
      return { docs: r.ids.flatMap((id) => byId.get(id) ?? []), total: r.total, page: r.page, statuses: r.statuses }; // one deleted in between is left out
    },

    async documentStats(userId, now = new Date()) {
      const op = "document_stats";
      const months = lastMonths(now);
      const r = await run<{ pages: number; count: number; critical: number; unreviewed: number; currency: string | null; months: DocStats["months"] }>(op, db().rpc("document_stats", {
        p_user_id: uuid(op, userId), p_month_start: `${months[5]}-01T00:00:00Z`, p_from: months[0], p_to: months[5],
      }));
      return {
        pages: r.pages, check: { count: r.count, critical: r.critical, unreviewed: r.unreviewed }, currency: r.currency,
        months: months.flatMap((key) => r.months.find((m) => m.key === key) ?? []), // dates are text as extracted: drop anything that isn't a real month
      };
    },

    async getDocument(userId, id) {
      const op = "get_document";
      const u = uuid(op, userId);
      let docId: string;
      try {
        docId = pgUuid(id);
      } catch {
        return undefined; // as the JSON store: an unknown id is simply not found
      }
      return readRecovered(op, u, async () => { for (let attempt = 1; ; attempt++) {
        const [d] = (await run<DocumentRow[]>(op, documents(u).eq("id", docId).limit(1))) ?? [];
        if (!d) return undefined;
        const [inv] = (await run<(InvoiceRow & Row)[]>(op, db().from("invoices").select("*").eq("user_id", u).eq("document_id", docId).limit(1))) ?? [];
        const items = inv ? await all<LineItemRow & Row>(op, () => db().from("invoice_line_items").select("*", COUNT).eq("user_id", u).eq("invoice_id", inv.id)) : [];
        const now = (await run<(Row & { version: number })[]>(op, documents(u).eq("id", docId).limit(1))) ?? [];
        if (unchanged([d], now)) return assemble(op, [d], inv ? [inv] : [], items)[0].doc;
        if (attempt >= READ_ATTEMPTS) throw new RepoError("conflict", op);
        await pause(READ_PAUSE_MS * attempt);
      } });
    },

    async listDocumentMeta(userId) {
      const op = "list_document_meta";
      const u = uuid(op, userId);
      // One table, owner filter explicit (service_role bypasses RLS). Fields are fixed at upload, so no version check.
      const list = await all<Row & { file_name: string; size_bytes: number | string; created_at: string }>(op, () =>
        db().from("documents").select("id,file_name,size_bytes,created_at", COUNT).eq("user_id", u).eq("kind", "invoice"));
      try {
        return list
          .map((r) => ({ id: r.id, fileName: r.file_name, size: Number(r.size_bytes), createdAt: new Date(r.created_at).toISOString() }))
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
          .map(({ fileName, size, createdAt }) => ({ fileName, size, createdAt }));
      } catch {
        throw new RepoError("unavailable", op);
      }
    },

    async insertDocument(doc) {
      const op = "insert_document";
      const r = rows(op, doc);
      const [ins] = (await run<{ version: number }[]>(op, db().from("documents").insert(r.document).select("version"))) ?? [];
      if (!r.invoice) return;
      // A document that already has an invoice (not done by uploads; possible for imported data): the invoice goes
      // through the transactional save. Not one transaction with the insert, so a failed save removes the new row,
      // but only if it is still exactly the row inserted: every committed save (ours too, if its reply was lost, or
      // another writer's) bumps the version, and the RPC's row lock makes a waiting delete re-check it.
      const u = r.document.user_id;
      const version = Number(ins?.version ?? 1);
      try {
        await save(op, u, rows(op, { ...doc, invoice: null, review: undefined }), r, version);
      } catch (e) {
        let removed: Row[] | null;
        try {
          removed = await run<Row[]>("insert_document_cleanup", db().from("documents").delete()
            .eq("user_id", u).eq("id", r.document.id).eq("version", version).select("id"));
        } catch (c) {
          logRepoError(c as RepoError); // run() only throws RepoErrors: op, category and SQLSTATE only
          throw new RepoError("unavailable", op, undefined, UNKNOWN_STATE);
        }
        if (removed?.length) throw e; // rolled back: nothing of this insert remains
        // Changed since the insert (our save may have committed) or already gone: kept, and not reported as rolled back.
        console.error(`[repo] ${op} cleanup skipped: document changed since insert`);
        throw new RepoError("conflict", op, undefined, UNKNOWN_STATE);
      }
    },

    async updateDocuments(userId, fn, lease) {
      return update("update_documents", userId, fn, lease);
    },

    async updateDocumentsIn(userId, ids, fn, lease) {
      return update("update_documents_in", userId, fn, lease, validIds(ids));
    },

    async listInvoiceSuppliers(userId) {
      const op = "list_invoice_suppliers";
      const u = uuid(op, userId);
      const list = await all<Row & { document_id: string; supplier_name: string | null }>(op, () =>
        db().from("invoices").select("id,document_id,supplier_name", COUNT).eq("user_id", u));
      return list.map((r) => ({ id: r.document_id, supplierName: r.supplier_name }));
    },

    async listFlagging(userId, id) {
      const op = "list_flagging";
      const u = uuid(op, userId);
      if (!validIds([id]).length) return [];
      return (await all<Row>(op, () => db().from("documents").select("id", COUNT).eq("user_id", u).eq("kind", "invoice")
        .contains("issues", JSON.stringify([{ relatedId: id }])))).map((r) => r.id);
    },


    async deleteDocuments(userId, ids, expiredBefore) {
      const op = "delete_documents";
      const u = uuid(op, userId);
      const valid = validIds(ids);
      const removed = new Set<string>();
      for (let i = 0; i < valid.length; i += DELETE_CHUNK) {
        let q = db().from("documents").delete().eq("user_id", u).in("id", valid.slice(i, i + DELETE_CHUNK)); // either kind: ids are explicit
        if (expiredBefore) q = q.lt("expires_at", iso(expiredBefore)); // an extension that landed after the sweep listed it wins
        const gone = await run<Row[]>(op, q.select("id"));
        for (const r of gone ?? []) removed.add(r.id);
      }
      return valid.filter((id) => removed.has(id)); // invoices and line items go by ON DELETE CASCADE; exports stay
    },

    async extendDocuments(userId, ids, until) {
      const op = "extend_documents";
      const u = uuid(op, userId);
      const valid = validIds(ids);
      const changed = new Set<string>();
      for (let i = 0; i < valid.length; i += DELETE_CHUNK) {
        const rows = await run<Row[]>(op, db().from("documents").update({ expires_at: iso(until) })
          .eq("user_id", u).in("id", valid.slice(i, i + DELETE_CHUNK)).select("id"));
        for (const r of rows ?? []) changed.add(r.id);
      }
      return valid.filter((id) => changed.has(id));
    },

    async listExpired(before, limit) {
      const op = "list_expired"; // the one query across owners: it only feeds the sweep, which deletes per owner
      const rows = await run<{ id: string; user_id: string; created_at: string }[]>(op, db().from("documents").select("id,user_id,created_at")
        .lt("expires_at", iso(before)).limit(limit));
      return (rows ?? []).map((r) => ({ userId: r.user_id, id: r.id, createdAt: r.created_at }));
    },

    async listExports(userId) {
      const op = "list_exports";
      const u = uuid(op, userId);
      return (await listExportRows(op, u)).map((r) => ({
        id: r.id, userId: r.user_id, at: new Date(r.created_at).toISOString(), format: r.format, docIds: r.document_ids,
      }));
    },

    async addExport(record: ExportRecord) {
      const op = "add_export";
      const u = uuid(op, record.userId);
      const at = new Date(record.at);
      if (Number.isNaN(at.getTime())) throw new RepoError("validation", op);
      await run(op, db().from("exports").insert({
        id: uuid(op, record.id), user_id: u, format: record.format,
        document_ids: record.docIds.map((id) => uuid(op, id)), created_at: at.toISOString(),
      }));
      // Trim only this owner's history to the newest 200. Not atomic with the insert: a concurrent add can leave a
      // few extra rows briefly; the next add trims them.
      const extra = (await listExportRows(op, u)).slice(EXPORTS_PER_USER).map((r) => r.id);
      for (let i = 0; i < extra.length; i += DELETE_CHUNK)
        await run(op, db().from("exports").delete().eq("user_id", u).in("id", extra.slice(i, i + DELETE_CHUNK)));
    },

    async setDocumentsClient(userId, ids, clientId) {
      const op = "set_documents_client";
      const u = uuid(op, userId);
      const c = clientId === null ? null : uuid(op, clientId);
      const valid = validIds(ids);
      const changed = new Set<string>();
      // The composite foreign key refuses another owner's client (SQLSTATE 23503).
      for (let i = 0; i < valid.length; i += DELETE_CHUNK) {
        const rows = await run<Row[]>(op, db().from("documents").update({ client_id: c })
          .eq("user_id", u).in("id", valid.slice(i, i + DELETE_CHUNK)).select("id"));
        for (const r of rows ?? []) changed.add(r.id);
      }
      return valid.filter((id) => changed.has(id));
    },

    async listClients(userId) {
      const op = "list_clients";
      const list = await all<Client>(op, () => db().from("clients").select("id,name", COUNT).eq("user_id", uuid(op, userId)));
      return list.sort((a, b) => a.name.localeCompare(b.name));
    },

    async addClient(userId, name) {
      const op = "add_client";
      const [row] = (await run<Client[]>(op, db().from("clients").insert({ user_id: uuid(op, userId), name: name.trim() }).select("id,name"))) ?? [];
      return row;
    },

    async deleteClient(userId, id) {
      const op = "delete_client";
      if (!validIds([id]).length) return;
      await run(op, db().from("clients").delete().eq("user_id", uuid(op, userId)).eq("id", id));
    },

    async listTemplates(userId) {
      const op = "list_templates";
      const list = await all<ExportTemplate>(op, () => db().from("export_templates").select("id,name,columns", COUNT).eq("user_id", uuid(op, userId)));
      return list.sort((a, b) => a.name.localeCompare(b.name));
    },

    async saveTemplate(userId, t) {
      const op = "save_template";
      const u = uuid(op, userId);
      const values = { name: t.name.trim(), columns: t.columns };
      const q = t.id
        ? db().from("export_templates").update(values).eq("user_id", u).eq("id", uuid(op, t.id))
        : db().from("export_templates").insert({ user_id: u, ...values });
      const [row] = (await run<ExportTemplate[]>(op, q.select("id,name,columns"))) ?? [];
      if (!row) throw new RepoError("not_found", op);
      return row;
    },

    async listSupplierAccounts(userId) {
      const op = "list_supplier_accounts";
      const u = uuid(op, userId);
      const out = new Map<string, string>();
      for (let after = ""; ; ) { // keyset paging, as all(), on this table's own key
        const page = (await run<{ supplier_key: string; account: string }[]>(op, db().from("supplier_accounts").select("supplier_key,account")
          .eq("user_id", u).gt("supplier_key", after).order("supplier_key").limit(PAGE))) ?? [];
        if (!page.length) return out;
        for (const r of page) out.set(r.supplier_key, r.account);
        after = page[page.length - 1].supplier_key;
      }
    },

    async setSupplierAccount(userId, key, account) {
      const op = "set_supplier_account";
      const u = uuid(op, userId);
      const mine = (q: Q) => q.eq("user_id", u).eq("supplier_key", key);
      if (!account) return void (await run(op, mine(db().from("supplier_accounts").delete())));
      const updated = await run<unknown[]>(op, mine(db().from("supplier_accounts").update({ account })).select("supplier_key"));
      if (!updated?.length) await run(op, db().from("supplier_accounts").insert({ user_id: u, supplier_key: key, account }));
    },

    async listStatements(userId) {
      const op = "list_statements";
      const u = uuid(op, userId);
      const list = await all<DocumentRow>(op, () => db().from("documents").select("*", COUNT).eq("user_id", u).eq("kind", "bank_statement"));
      return list.map((d) => rowsToDoc(d, null)).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    },

    async getStatement(userId, id) {
      const op = "get_statement";
      const u = uuid(op, userId);
      if (!validIds([id]).length) return undefined;
      const [d] = (await run<DocumentRow[]>(op, db().from("documents").select("*").eq("user_id", u).eq("kind", "bank_statement").eq("id", id).limit(1))) ?? [];
      return d && rowsToDoc(d, null);
    },

    async updateStatement(userId, id, fn, lease) {
      const op = "update_statement";
      const u = uuid(op, userId);
      if (!validIds([id]).length) return undefined;
      const one = () => db().from("documents").select("*").eq("user_id", u).eq("kind", "bank_statement").eq("id", id).limit(1);
      for (let attempt = 1; ; attempt++) {
        const [row] = (await run<DocumentRow[]>(op, one())) ?? [];
        if (!row) return undefined;
        const version = Number(row.version);
        const doc = rowsToDoc(row, null);
        const result = fn(doc);
        if (result instanceof Promise) throw new Error("repository callbacks must be synchronous");
        const statement = doc.statement ? stripNul(wellFormed(doc.statement)) : null;
        if (!lease) {
          const saved = await run<Row[]>(op, db().from("documents")
            .update({ status: doc.status, extractor: doc.extractor, error: doc.error, issues: doc.issues, quality: doc.quality ?? null, statement })
            .eq("user_id", u).eq("id", id).eq("version", version).select("id"));
          if (saved?.length) return result;
        } else {
          // The data goes first, only while the document is still being processed at the version read; the job is then
          // completed (fenced by the lease, usage recorded) in one transaction. A crash in between leaves the document
          // processing: its lease expires and the job runs again, overwriting this.
          const [w] = (await run<{ version: number }[]>(op, db().from("documents").update({ statement, extractor: doc.extractor })
            .eq("user_id", u).eq("id", id).eq("version", version).eq("status", "processing").select("version"))) ?? [];
          if (w) {
            const data = await run<unknown>(op, db().rpc("complete_extraction_job", {
              p_job_id: lease.jobId, p_worker: lease.worker, p_attempt: lease.attempt, p_user_id: u, p_document_id: id,
              p_expected_version: Number(w.version), p_status: doc.status, p_extractor: doc.extractor, p_error: doc.error,
              p_issues: doc.issues, p_quality: doc.quality ?? null, p_invoice: null, p_line_items: [],
            }));
            const outcome = (Array.isArray(data) ? data[0] : data as { outcome?: string } | null)?.outcome;
            if (outcome === "saved") return result;
            if (outcome === "lease_lost" || outcome === "document_changed") throw new RepoError("lease_lost", op);
            if (outcome !== "version_conflict") throw new RepoError("unavailable", op);
          } else if (row.status !== "processing") throw new RepoError("lease_lost", op); // changed outside the job
        }
        if (attempt >= ATTEMPTS) throw new RepoError("conflict", op);
      }
    },

    async deleteTemplate(userId, id) {
      const op = "delete_template";
      if (!validIds([id]).length) return;
      await run(op, db().from("export_templates").delete().eq("user_id", uuid(op, userId)).eq("id", id));
    },
  };
}

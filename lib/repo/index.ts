// Metadata storage behind one async interface, so a Postgres repository can replace the JSON file later.
// Persistence and owner scoping only: duplicate checks, review rules and status decisions stay with the callers.
import { defaultStore } from "../env.ts";
import type { ExportCheck } from "../review.ts";
import type { Client, Doc, ExportRecord, ExportTemplate, TemplateColumn } from "../schema.ts";
import { checkAdminConfig, supabaseAdmin } from "../supabase/admin.ts";
import { SUPABASE_URL } from "../supabase/config.ts";
import { RepoError } from "./errors.ts";
import type { SortDir, SortKey } from "../doc-sort.ts";
import { jsonRepo } from "./json.ts";
import { createSupabaseRepo } from "./supabase.ts";

/** What the upload page needs for its duplicate check; set once at upload and never changed. */
export type DocMeta = Pick<Doc, "fileName" | "size" | "createdAt">;

/** What the document list asks for. No field = no filter. client: "none" = not filed. sort: newest upload first unless given; blanks come last either way. activity: last change, or upload while in progress. */
export type DocSearch = { statuses?: string[]; duplicates?: boolean; client?: string; q?: string; sort?: SortKey | "activity"; dir?: SortDir; page?: number; size: number };
/** total: how many matched. page: the one returned (the last, when asked for one past the end). statuses: counts over all the owner's documents. */
export type DocPage = { docs: Doc[]; total: number; page: number; statuses: Record<string, number> };
/** The dashboard's totals over all the owner's documents. months: only those with invoices, in the most common currency. */
export type DocStats = { pages: number; check: ExportCheck; currency: string | null; months: { key: string; total: number; tax: number; count: number }[] };

/** A worker's hold on one extraction job: (worker, attempt) is the fencing token the database checks. */
export type Lease = { jobId: string; worker: string; attempt: number; documentId: string };

export interface Repo {
  /** The owner's documents, newest first. Jobs interrupted by a restart become retryable failures. */
  listDocuments(userId: string): Promise<Doc[]>;
  /** One page of the owner's documents, filtered and sorted by the store. Recovers interrupted jobs like listDocuments. */
  searchDocuments(userId: string, s: DocSearch): Promise<DocPage>;
  documentStats(userId: string, now?: Date): Promise<DocStats>;
  /** Only the owner's upload metadata (documents table only), newest first. Never blocked by in-flight extractions. */
  listDocumentMeta(userId: string): Promise<DocMeta[]>;
  /** One of the owner's documents; someone else's, unowned or unknown ids all give undefined. */
  getDocument(userId: string, id: string): Promise<Doc | undefined>;
  insertDocument(doc: Doc): Promise<void>;
  /**
   * Atomic read-modify-write over all of the owner's documents (duplicate checks span them). `fn` changes the docs
   * in place and must be synchronous; it is also where status checks act as the claim for processing.
   * With a lease (Postgres only), the leased document is saved only while the lease holds, and the save completes
   * its job in the same transaction; a lost lease throws RepoError "lease_lost" and saves nothing for it.
   */
  updateDocuments<T>(userId: string, fn: (docs: Doc[]) => T, lease?: Lease): Promise<T>;
  /**
   * updateDocuments over only the owner's documents among `ids` (listing order; unknown or other owners' ids are
   * simply absent): nothing else is read. Same atomicity, version checks and lease rules. For writes that touch a
   * known few documents; `ids` must include every document `fn` needs to see.
   */
  updateDocumentsIn<T>(userId: string, ids: string[], fn: (docs: Doc[]) => T, lease?: Lease): Promise<T>;
  /** Document id and supplier name of each of the owner's invoices (no line items): what a duplicate scope needs. */
  listInvoiceSuppliers(userId: string): Promise<{ id: string; supplierName: string | null }[]>;
  /** Ids of the owner's documents with an issue whose relatedId is `id`. */
  listFlagging(userId: string, id: string): Promise<string[]>;
  /** Removes the owner's documents among `ids` (only those expiring before `expiredBefore`, when given); returns the ids actually removed. */
  deleteDocuments(userId: string, ids: string[], expiredBefore?: string): Promise<string[]>;
  /** Sets the expiry of the owner's documents among `ids` to `until`; returns the ids changed. Never bumps their version. */
  extendDocuments(userId: string, ids: string[], until: string): Promise<string[]>;
  /** For the retention sweep only (server-side, across owners): up to `limit` documents that expired before `before`. */
  listExpired(before: string, limit: number): Promise<{ userId: string; id: string; createdAt: string }[]>;
  /** The owner's exports, newest first. */
  listExports(userId: string): Promise<ExportRecord[]>;
  addExport(record: ExportRecord): Promise<void>;
  /** Files the owner's documents among `ids` under `clientId` (one of the owner's clients) or none; returns the ids changed. */
  setDocumentsClient(userId: string, ids: string[], clientId: string | null): Promise<string[]>;
  /** The owner's client folders, by name. */
  listClients(userId: string): Promise<Client[]>;
  /** RepoError "conflict" when the owner already has a client with that name (ignoring case and outer spaces). */
  addClient(userId: string, name: string): Promise<Client>;
  /** Its documents stay, unfiled. */
  deleteClient(userId: string, id: string): Promise<void>;
  /** The owner's saved export templates, by name. */
  listTemplates(userId: string): Promise<ExportTemplate[]>;
  /** Creates (no id) or replaces one of the owner's templates. RepoError "conflict" on a duplicate name, "not_found" for another owner's id. */
  saveTemplate(userId: string, t: { id?: string; name: string; columns: TemplateColumn[] }): Promise<ExportTemplate>;
  deleteTemplate(userId: string, id: string): Promise<void>;
  /** The account/ledger remembered per supplier, keyed by dupKey(supplier name). */
  listSupplierAccounts(userId: string): Promise<Map<string, string>>;
  /** null forgets it. */
  setSupplierAccount(userId: string, supplierKey: string, account: string | null): Promise<void>;
  /** The owner's bank statements (documents of kind "bank_statement"), newest first. Invoice methods never see them. */
  listStatements(userId: string): Promise<Doc[]>;
  getStatement(userId: string, id: string): Promise<Doc | undefined>;
  /**
   * Read-modify-write of one statement with a version check (retried on a concurrent change; `fn` must be synchronous
   * and may run more than once). undefined when it doesn't exist. With a lease (Postgres only) the save completes the
   * job, fenced like an invoice's; a lost lease throws RepoError "lease_lost".
   */
  updateStatement<T>(userId: string, id: string, fn: (doc: Doc) => T, lease?: Lease): Promise<T | undefined>;
}

/**
 * DATA_STORE picks the backend: "json" (the default outside production; production must set it) = data/db.json; "supabase" = Postgres via the service-role
 * client, whose settings are checked here so a bad configuration fails at startup. Never falls back to the other one.
 */
export function selectRepo(store = process.env.DATA_STORE || defaultStore(), serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY): Repo {
  if (store === "json") return jsonRepo;
  if (store === "supabase") {
    checkAdminConfig(SUPABASE_URL, serviceKey);
    return createSupabaseRepo(supabaseAdmin);
  }
  throw new RepoError("config", "select_repo", undefined, 'DATA_STORE must be "json" or "supabase".');
}

export const repo: Repo = selectRepo();

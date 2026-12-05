// Metadata storage behind one async interface, so a Postgres repository can replace the JSON file later.
// Persistence and owner scoping only: duplicate checks, review rules and status decisions stay with the callers.
import { defaultStore } from "../env.ts";
import type { Doc, ExportRecord } from "../schema.ts";
import { checkAdminConfig, supabaseAdmin } from "../supabase/admin.ts";
import { SUPABASE_URL } from "../supabase/config.ts";
import { RepoError } from "./errors.ts";
import { jsonRepo } from "./json.ts";
import { createSupabaseRepo } from "./supabase.ts";

/** What the upload page needs for its duplicate check; set once at upload and never changed. */
export type DocMeta = Pick<Doc, "fileName" | "size" | "createdAt">;

/** A worker's hold on one extraction job: (worker, attempt) is the fencing token the database checks. */
export type Lease = { jobId: string; worker: string; attempt: number; documentId: string };

export interface Repo {
  /** The owner's documents, newest first. Jobs interrupted by a restart become retryable failures. */
  listDocuments(userId: string): Promise<Doc[]>;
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
  listExpired(before: string, limit: number): Promise<{ userId: string; id: string }[]>;
  /** The owner's exports, newest first. */
  listExports(userId: string): Promise<ExportRecord[]>;
  addExport(record: ExportRecord): Promise<void>;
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

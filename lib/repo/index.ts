// Metadata storage behind one async interface, so a Postgres repository can replace the JSON file later.
// Persistence and owner scoping only: duplicate checks, review rules and status decisions stay with the callers.
import type { Doc, ExportRecord } from "../schema.ts";
import { checkAdminConfig, supabaseAdmin } from "../supabase/admin.ts";
import { SUPABASE_URL } from "../supabase/config.ts";
import { RepoError } from "./errors.ts";
import { jsonRepo } from "./json.ts";
import { createSupabaseRepo } from "./supabase.ts";

/** What the upload page needs for its duplicate check; set once at upload and never changed. */
export type DocMeta = Pick<Doc, "fileName" | "size" | "createdAt">;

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
   */
  updateDocuments<T>(userId: string, fn: (docs: Doc[]) => T): Promise<T>;
  /** Removes the owner's documents among `ids`; returns the ids actually removed. */
  deleteDocuments(userId: string, ids: string[]): Promise<string[]>;
  /** The owner's exports, newest first. */
  listExports(userId: string): Promise<ExportRecord[]>;
  addExport(record: ExportRecord): Promise<void>;
}

/**
 * DATA_STORE picks the backend: unset or "json" (default) = data/db.json; "supabase" = Postgres via the service-role
 * client, whose settings are checked here so a bad configuration fails at startup. Never falls back to the other one.
 */
export function selectRepo(store = process.env.DATA_STORE || "json", serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY): Repo {
  if (store === "json") return jsonRepo;
  if (store === "supabase") {
    checkAdminConfig(SUPABASE_URL, serviceKey);
    return createSupabaseRepo(supabaseAdmin);
  }
  throw new RepoError("config", "select_repo", undefined, 'DATA_STORE must be "json" or "supabase".');
}

export const repo: Repo = selectRepo();

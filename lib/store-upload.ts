// Storing one uploaded PDF and its record, shared by invoice and bank statement uploads (moved from app/api/documents).
import "server-only";
import { direct } from "./direct-upload.ts";
import { files as pdfs, putOutcome } from "./files.ts";
import { repo } from "./repo/index.ts";
import { isDefinitive, logRepoError, RepoError, toRepoError } from "./repo/errors.ts";
import type { Doc } from "./schema.ts";
import { STORAGE_FULL, storageFull } from "./uploads.ts";

const STORE_FAILED = "The file couldn't be saved. Try again.";
const PUT_FAILED = {
  invalid: { error: "The file was rejected by storage. Check its size and type.", retry: false },
  conflict: { error: STORE_FAILED, retry: true },
  config: { error: "File storage is not configured correctly. Contact support.", retry: false },
  ambiguous: { error: "Storage is temporarily unavailable. Try again shortly.", retry: true },
} as const;
type StoreFailure = { error: string; retry: boolean; config: boolean };

/**
 * Saves one upload's PDF (files.put on the DATA_STORE backend; on Supabase the key is pdfKey(owner, id) =
 * storage_path), then its record. Returns null when both are stored, else a safe failure; never throws, so one
 * file's failure can't stop the rest of the batch. The owner is always the signed-in user and the id a fresh UUID.
 */
export async function store(doc: Doc, buf: Buffer): Promise<StoreFailure | null> {
  if (direct.client && (await storageFull(direct.client(), doc.userId, buf.length))) return { error: STORAGE_FULL, retry: false, config: false };
  try {
    await pdfs.put(doc.userId, doc.id, buf);
  } catch (e) {
    // No record without a stored PDF, and never a cleanup here: an ambiguous upload may have stored the object, and
    // a conflict is someone else's object. Leftovers are for a future reconciliation job.
    const outcome = putOutcome(e);
    const category = e instanceof RepoError ? e.code : "unknown"; // never the raw provider message
    console.error(`[upload] PDF store failed: ${JSON.stringify({ documentId: doc.id, userId: doc.userId, at: new Date().toISOString(), category, outcome })}`);
    return { ...PUT_FAILED[outcome], config: outcome === "config" };
  }
  try {
    await repo.insertDocument(doc);
    return null;
  } catch (e) {
    const err = toRepoError("insert_document", e); // category and SQLSTATE only, never raw database or file text
    logRepoError(err);
    const failed = { error: e instanceof RepoError ? e.message : STORE_FAILED, retry: true, config: false };
    // A lost reply can hide a committed insert: keep the PDF of a record that exists, and of one we can't check.
    let exists: boolean | null;
    try {
      exists = !!(await (doc.kind === "bank_statement" ? repo.getStatement(doc.userId, doc.id) : repo.getDocument(doc.userId, doc.id)));
    } catch {
      exists = null;
    }
    if (exists) return null;
    if (exists === null) {
      console.error(`[upload] doc ${doc.id} store failed and its record could not be checked; its PDF may be orphaned`);
    } else if (!isDefinitive(err)) {
      // No row yet proves nothing: an insert still in flight may commit after this lookup, so its PDF must stay.
      console.error(`[upload] doc ${doc.id} insert outcome unknown and no record found yet; its PDF is kept and may be orphaned`);
    } else {
      try {
        await pdfs.remove(doc.userId, doc.id); // best effort: this upload's own PDF, its insert definitely not committed
      } catch (c) {
        const category = c instanceof RepoError ? c.code : "unknown";
        console.error(`[upload] PDF cleanup failed: ${JSON.stringify({ documentId: doc.id, userId: doc.userId, at: new Date().toISOString(), category })}; an orphaned PDF may remain`);
      }
    }
    return failed;
  }
}

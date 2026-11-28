import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { isId } from "@/lib/db";
import { inspectPdf, MAX_FILES } from "@/lib/extract";
import { files as pdfs, putOutcome } from "@/lib/files";
import { startExtraction } from "@/lib/jobs";
import { revalidateAll } from "@/lib/pipeline";
import { ownerId, unauthorized } from "@/lib/owner";
import { holdSummary, needsConfirmation } from "@/lib/quality-messages";
import { repo } from "@/lib/repo";
import { isDefinitive, logRepoError, RepoError, toRepoError } from "@/lib/repo/errors";
import type { Doc } from "@/lib/schema";
import { sanitizeFileName } from "@/lib/upload";

export async function GET() {
  const owner = await ownerId();
  return owner ? NextResponse.json(await repo.listDocuments(owner)) : unauthorized();
}

/**
 * Multipart upload: field "files". Each file is validated and quality-screened independently.
 * Files with quality warnings are stored "on_hold" and extracted only after the user continues.
 */
export async function POST(req: Request) {
  const owner = await ownerId();
  if (!owner) return unauthorized();
  const files = (await req.formData()).getAll("files").filter((f): f is File => f instanceof File);
  if (!files.length) return NextResponse.json({ error: "No files uploaded" }, { status: 400 });
  if (files.length > MAX_FILES) return NextResponse.json({ error: `Upload at most ${MAX_FILES} files at once` }, { status: 400 });

  const results: { fileName: string; id?: string; error?: string; retry?: boolean; hold?: { title: string; reasons: string[] }; notes?: string[] }[] = [];
  const accepted: string[] = [];
  let misconfigured = false;
  for (const file of files) {
    const fileName = sanitizeFileName(file.name);
    const buf = Buffer.from(await file.arrayBuffer());
    const check = await inspectPdf(buf);
    if ("error" in check) {
      results.push({ fileName, error: check.error });
      continue;
    }
    const id = randomUUID();
    const at = new Date().toISOString();
    const held = needsConfirmation(check.quality);
    const doc: Doc = { id, userId: owner, fileName, size: buf.length, pages: check.pages, status: held ? "on_hold" : "queued", extractor: null, error: null, invoice: null, issues: [], quality: check.quality, createdAt: at, updatedAt: at };
    const failed = await store(doc, buf);
    if (failed) {
      misconfigured ||= failed.config;
      results.push({ fileName, error: failed.error, ...(failed.retry && { retry: true }) });
      continue;
    }
    if (!held) accepted.push(id);
    const notes = check.quality.warnings.filter((w) => w.level === "note").map((w) => w.message);
    results.push({ fileName, id, ...(held && { hold: holdSummary(check.quality)! }), ...(notes.length && { notes }) });
  }

  // One durable job per accepted document (Postgres), then return without waiting for extraction. A crash before the
  // enqueue leaves a document "queued" with no job; the stale sweep marks it failed for Reprocess after 15 minutes.
  await startExtraction(owner, accepted);
  const status = results.some((r) => r.id) ? 201 : misconfigured ? 500 : results.some((r) => r.retry) ? 503 : 400;
  return NextResponse.json({ results }, { status });
}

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
async function store(doc: Doc, buf: Buffer): Promise<StoreFailure | null> {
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
      exists = !!(await repo.getDocument(doc.userId, doc.id));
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

/** Bulk delete: { ids: string[] } */
export async function DELETE(req: Request) {
  const owner = await ownerId();
  if (!owner) return unauthorized();
  const body = await req.json().catch(() => null);
  const ids: string[] = Array.isArray(body?.ids) ? body.ids.filter((x: unknown) => typeof x === "string" && isId(x)) : [];
  let removed: string[];
  try {
    removed = await repo.deleteDocuments(owner, ids); // only ids the store confirms it removed
  } catch (e) {
    // e.g. 40P01 (deadlock victim) or 40001: the failed statement rolled back. Earlier chunks may already be gone.
    const err = toRepoError("delete_documents", e);
    logRepoError(err);
    return err.code === "conflict"
      ? NextResponse.json({ error: "Some documents were busy and weren't deleted. Try again.", retry: true }, { status: 409 })
      : NextResponse.json({ error: "Documents couldn't be deleted right now. Try again shortly.", retry: true }, { status: 503 });
  }
  try {
    // Separate step: a duplicate flag that pointed at a removed copy clears. If this fails, a stale flag stays until a later
    // write whose duplicate scope includes that document (an edit, extraction or delete in its supplier group).
    if (removed.length) await repo.updateDocuments(owner, (docs) => revalidateAll(docs, owner));
  } finally {
    // Not one transaction with the database delete: the removed documents' files go even if the re-check failed.
    await removePdfs(owner, removed);
  }
  return NextResponse.json({ removed: removed.length });
}

/**
 * Best-effort cleanup of PDFs whose records are already gone; never throws. The key comes from the signed-in owner and
 * a confirmed-deleted UUID only. A failure leaves an orphan and logs ids, time and category for later reconciliation.
 */
async function removePdfs(owner: string, ids: string[]) {
  const results = await Promise.allSettled(ids.map(async (id) => pdfs.remove(owner, id)));
  const at = new Date().toISOString();
  results.forEach((r, i) => {
    if (r.status === "fulfilled") return;
    const category = r.reason instanceof RepoError ? r.reason.code : "unknown"; // never the raw provider message
    console.error(`[delete] PDF cleanup failed: ${JSON.stringify({ documentId: ids[i], userId: owner, at, category })}; an orphaned PDF may remain`);
  });
}

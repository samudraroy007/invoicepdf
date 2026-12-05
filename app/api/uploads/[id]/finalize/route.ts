import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { isId } from "@/lib/db";
import { direct } from "@/lib/direct-upload";
import { inspectPdf, MAX_MB } from "@/lib/extract";
import { files } from "@/lib/files";
import { startExtraction } from "@/lib/jobs";
import { unauthorized, workspace } from "@/lib/owner";
import { expiryFrom, RETENTION_DAYS } from "@/lib/retention";
import { holdSummary, needsConfirmation, type Quality } from "@/lib/quality-messages";
import { repo } from "@/lib/repo";
import { logRepoError, RepoError, toRepoError } from "@/lib/repo/errors";
import { claimFinalize, finalizeIntent, getIntent, rejectIntent, releaseFinalize, UPLOAD_BUCKET } from "@/lib/uploads";

type Ctx = { params: Promise<{ id: string }> };
const fail = (error: string, status: number, retry = false) => NextResponse.json({ error, ...(retry && { retry: true }) }, { status });
const notes = (q: Quality | null | undefined) => (q?.warnings ?? []).filter((w) => w.level === "note").map((w) => w.message);
const UNFINISHED = "The file hasn't finished uploading. Try again.";

/**
 * Step 3 of a direct upload. Idempotent: repeating it (double click, lost reply, retry) never makes a second document
 * or job. The object is found only at the path the database recorded for this owner's intent; its real size and contents
 * and SHA-256 are checked here (the existing inspectPdf, once), then the document and the finalized state are written in one
 * transaction and the existing durable job is enqueued. The result is one entry of POST /api/documents' results.
 */
export async function POST(_: Request, { params }: Ctx) {
  const ws = await workspace();
  if (!ws) return unauthorized();
  const owner = ws.ownerId;
  const client = direct.client;
  if (!client) return fail("Direct uploads need the Supabase storage backend.", 404);
  const { id } = await params;
  if (!isId(id)) return fail("Not found", 404);

  try {
    const sb = client();
    const intent = await getIntent(sb, owner, id);
    if (!intent) return fail("Not found", 404);

    if (intent.state === "finalized") return respond(owner, intent.documentId, intent.fileName, 200);
    if (intent.state !== "pending") return fail("This upload was rejected. Choose the file again.", 422);
    if (Date.parse(intent.expiresAt) <= Date.now()) return fail("This upload expired. Choose the file again.", 410);

    // One request at a time downloads and inspects the PDF (a 60 s database lease; a crashed holder's lease expires).
    const claim = await claimFinalize(sb, owner, intent.id);
    if (claim === "busy") return fail("This file is already being checked. Try again in a moment.", 409, true);
    if (claim === "already_finalized") return respond(owner, intent.documentId, intent.fileName, 200);
    if (claim === "expired") return fail("This upload expired. Choose the file again.", 410);
    if (claim !== "claimed") return fail(claim === "not_found" ? "Not found" : "This upload was rejected. Choose the file again.", claim === "not_found" ? 404 : 422);
    // From here every retryable exit gives the lease back so the retry need not wait for it.
    const retryable = (res: NextResponse) => releaseFinalize(sb, owner, intent.id).then(() => res);

    // Size first, from storage's metadata: an oversized or missing object is never downloaded into memory.
    const info = await sb.storage.from(UPLOAD_BUCKET).info(intent.storagePath);
    if (info.error || !info.data) {
      const status = (info.error as { status?: number } | null)?.status;
      const missing = status === 404 || status === 400 || /not found/i.test(String((info.error as Error | null)?.message));
      return retryable(missing ? fail(UNFINISHED, 409, true) : fail("Storage is temporarily unavailable. Try again shortly.", 503, true));
    }
    if (info.data.size !== intent.declaredSize || intent.declaredSize > MAX_MB * 1024 * 1024) return reject(owner, intent, "The uploaded file didn't match what was announced.");

    let buf: Buffer;
    try {
      buf = await files.get(owner, intent.documentId);
    } catch (e) {
      if (e instanceof RepoError && e.code === "not_found") return retryable(fail(UNFINISHED, 409, true));
      throw e;
    }
    // The stored object must be exactly the file this intent was made for: a 409 on upload means "something is already
    // there", not "it is yours". Hashed once, from the bytes already downloaded for inspection.
    const same = buf.length === intent.declaredSize && intent.sha256 !== null && createHash("sha256").update(buf).digest("hex") === intent.sha256;
    const check = same ? await inspectPdf(buf) : { error: "The uploaded file didn't match what was announced." };
    if ("error" in check) return reject(owner, intent, check.error);

    const held = needsConfirmation(check.quality);
    const r = await finalizeIntent(sb, owner, intent.id, { size: buf.length, pages: check.pages, status: held ? "on_hold" : "queued", quality: check.quality });
    // The database gives every upload the free RETENTION_DAYS; a paid plan keeps it longer. Best effort: on failure the
    // document simply keeps the shorter period, which the user can extend.
    if (r.outcome === "created" && ws.perks.retentionDays !== RETENTION_DAYS)
      await repo.extendDocuments(owner, [r.documentId ?? intent.documentId], expiryFrom(Date.now(), ws.perks.retentionDays)).catch((e) => logRepoError(toRepoError("extend_documents", e)));
    if (r.outcome === "created" || r.outcome === "already_finalized") return respond(owner, r.documentId ?? intent.documentId, intent.fileName, r.outcome === "created" ? 201 : 200);
    if (r.outcome === "expired") return fail("This upload expired. Choose the file again.", 410);
    return fail("This upload can't be completed. Choose the file again.", 409);
  } catch (e) {
    const err = toRepoError("finalize_upload", e);
    logRepoError(err);
    if (direct.client) await releaseFinalize(direct.client(), owner, id);
    return err.code === "config" ? fail("File storage is not configured correctly. Contact support.", 500) : fail("The file couldn't be saved. Try again.", 503, true);
  }
}

/** Validation failed: the intent can't be finalized any more, and the object goes now (cleanup repeats it if this fails). */
async function reject(owner: string, intent: { id: string; documentId: string }, message: string) {
  await rejectIntent(direct.client!(), owner, intent.id).catch(() => false);
  await files.remove(owner, intent.documentId).catch(() => undefined);
  return fail(message, 422);
}

/** The finalized document's result; starts extraction (idempotent) if it is still waiting for its job. */
async function respond(owner: string, documentId: string, fileName: string, status: number) {
  const doc = await repo.getDocument(owner, documentId);
  if (!doc) return fail("This document was deleted.", 410);
  if (doc.status === "queued") await startExtraction(owner, [doc.id]); // marks it failed (Reprocess) if the job can't be created
  const hold = doc.status === "on_hold" ? holdSummary(doc.quality) : null;
  const n = notes(doc.quality);
  return NextResponse.json({ fileName, id: doc.id, ...(hold && { hold }), ...(n.length && { notes: n }) }, { status });
}

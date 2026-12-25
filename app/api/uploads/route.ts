import { NextResponse } from "next/server";
import { direct } from "@/lib/direct-upload";
import { MAX_MB } from "@/lib/extract";
import { ownerId, unauthorized } from "@/lib/owner";
import { PAGE_LIMIT, UPLOAD_LIMIT, logRepoError, toRepoError } from "@/lib/repo/errors";
import { createIntent, rejectIntent, STORAGE_FULL, storageFull, UPLOAD_BUCKET } from "@/lib/uploads";
import { effectiveLimit, planPageLimit } from "@/lib/billing";
import { quotaLimits } from "@/lib/usage";
import { sanitizeFileName } from "@/lib/upload";

const bad = (error: string, status = 400) => NextResponse.json({ error }, { status });

/**
 * Step 1 of a direct upload: { fileName, size, type, sha256 } -> { intentId, path, token, uploadUrl, expiresAt }. The PDF then goes
 * straight to Supabase Storage (the browser: the SDK's uploadToSignedUrl(path, token); an API key client: PUT to uploadUrl) and
 * POST /api/uploads/<intentId>/finalize finishes it. Only metadata passes here. The owner is the signed-in user; the path is built by the
 * database from server-generated ids and the token is valid for that path only, so the client can't choose where it
 * writes. Nothing the client declares is trusted: finalize re-checks the real object.
 */
export async function POST(req: Request) {
  const owner = await ownerId();
  if (!owner) return unauthorized();
  const client = direct.client;
  if (!client) return bad("Direct uploads need the Supabase storage backend.", 404);

  const body = (await req.json().catch(() => null)) as { fileName?: unknown; size?: unknown; type?: unknown; sha256?: unknown } | null;
  const { fileName, size, type, sha256 } = body ?? {};
  if (typeof fileName !== "string" || !/\.pdf$/i.test(fileName) || fileName.length > 255 || /[\u0000-\u001f]/.test(fileName)) return bad("Only PDF files can be uploaded.");
  if (type !== "application/pdf") return bad("Only PDF files can be uploaded.");
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 1) return bad("This file is empty.");
  if (size > MAX_MB * 1024 * 1024) return bad(`File is larger than ${MAX_MB} MB`);
  // Identifies the exact file so retries reuse its intent; only a claim, finalize hashes the real object.
  if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) return bad("The file's checksum is missing. Reload the page and try again.");

  try {
    const sb = client();
    if (await storageFull(sb, owner, size)) return bad(STORAGE_FULL, 429);
    const maxPages = effectiveLimit(await planPageLimit(() => sb, owner), quotaLimits().maxPagesMonth);
    const intent = await createIntent(sb, owner, sanitizeFileName(fileName), size, sha256, { maxPages });
    // This owner's identical file was already hash-verified and finalized: no upload URL, finalize returns that document.
    if (intent.finalized) return NextResponse.json({ intentId: intent.id, finalized: true, expiresAt: intent.expiresAt }, { status: 200 });
    const { data, error } = await sb.storage.from(UPLOAD_BUCKET).createSignedUploadUrl(intent.storagePath); // no upsert: one object per path
    if (error || !data?.token || data.path !== intent.storagePath) {
      console.error(`[upload] signed URL failed: ${JSON.stringify({ intentId: intent.id })}`);
      await rejectIntent(sb, owner, intent.id).catch(() => false); // stop it counting as pending
      return bad("Uploads are temporarily unavailable. Try again shortly.", 503);
    }
    return NextResponse.json({ intentId: intent.id, path: data.path, token: data.token, uploadUrl: data.signedUrl, expiresAt: intent.expiresAt }, { status: 201 });
  } catch (e) {
    const err = toRepoError("create_upload_intent", e);
    if (err.code === "quota") {
      return bad(err.sqlState === PAGE_LIMIT ? "Your monthly page limit has been reached. Upgrade on the Plan and billing page, or wait until next month." : err.sqlState === UPLOAD_LIMIT ? "Too many uploads are in progress. Wait for some to finish, then try again." : "Too many documents are waiting to be processed. Wait for some to finish.", 429);
    }
    logRepoError(err);
    return err.code === "config" ? bad("File storage is not configured correctly. Contact support.", 500) : bad("Uploads are temporarily unavailable. Try again shortly.", 503);
  }
}

import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { RepoError, type RepoErrorCode } from "./repo/errors.ts";
import { storagePath } from "./repo/mappers.ts";
import { supabaseAdmin } from "./supabase/admin.ts";

// Private `documents` bucket, server-side only (service-role client): no public or signed URLs.
// Object key: `<user_uuid>/<document_uuid>.pdf`, built with storagePath(userId, docId) from lib/repo/mappers.
// Failures are RepoErrors (fixed messages): provider text, URLs and keys never reach callers or logs.

export const BUCKET = "documents";
const KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.pdf$/;

/** Throws RepoError("validation") unless `key` is exactly `<uuid>/<uuid>.pdf` (lowercase): no traversal, no extra segments. */
export function assertPdfKey(op: string, key: unknown): asserts key is string {
  if (typeof key !== "string" || !KEY.test(key)) throw new RepoError("validation", op, undefined, "Invalid storage object key.");
}

/** The user-owned key for a document's PDF; throws if either id is not a UUID. */
export const pdfKey = storagePath;

function toStorageError(op: string, e: unknown): RepoError {
  if (e instanceof RepoError) return e;
  const raw = e as { status?: unknown; statusCode?: unknown; code?: unknown; message?: unknown } | null;
  // storage-js puts the HTTP status in `status` and the API's own code in `statusCode`; a duplicate can be HTTP 400
  // with statusCode "409", so the API code wins when it is a status number.
  const api = String(raw?.statusCode ?? "");
  const status = /^\d{3}$/.test(api) ? Number(api) : Number(raw?.status);
  const missing = status === 404 || /not found/i.test(String(raw?.message)); // download of a missing key can be a 400 "Object not found"
  const code: RepoErrorCode =
    status === 409 || raw?.code === "ResourceAlreadyExists" ? "conflict" : missing ? "not_found" : [400, 413, 415, 422].includes(status) ? "validation" : status === 401 || status === 403 ? "config" : "unavailable";
  return new RepoError(code, op);
}

async function run<T>(op: string, key: unknown, fn: (bucket: ReturnType<SupabaseClient["storage"]["from"]>) => Promise<T>, client?: SupabaseClient): Promise<T> {
  assertPdfKey(op, key);
  try {
    return await fn((client ?? supabaseAdmin()).storage.from(BUCKET));
  } catch (e) {
    throw toStorageError(op, e);
  }
}

const check = (error: unknown) => {
  if (error) throw error;
};

/** Stores a new PDF. Never overwrites: an existing key is a "conflict" RepoError. `client` is for tests. */
export const uploadPdf = (key: string, bytes: Buffer | Uint8Array, client?: SupabaseClient) =>
  run("storage.upload", key, async (b) => check((await b.upload(key, bytes, { contentType: "application/pdf", upsert: false })).error), client);

/** The PDF's bytes; "not_found" if absent. */
export const downloadPdf = (key: string, client?: SupabaseClient) =>
  run("storage.download", key, async (b) => {
    const { data, error } = await b.download(key);
    check(error);
    return Buffer.from(await data!.arrayBuffer());
  }, client);

/** The PDF as a stream, for the preview/download route; errors ("not_found" etc.) are raised before any bytes flow. */
export const streamPdf = (key: string, client?: SupabaseClient) =>
  run("storage.download", key, async (b) => {
    const { data, error } = await b.download(key).asStream();
    check(error);
    return data as ReadableStream<Uint8Array>;
  }, client);

/** Removes the PDF. Idempotent: deleting a missing object succeeds. */
export const deletePdf = (key: string, client?: SupabaseClient) =>
  run("storage.delete", key, async (b) => check((await b.remove([key])).error), client);

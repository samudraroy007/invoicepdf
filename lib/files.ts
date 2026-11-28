// PDF bytes behind one async interface, on the same backend DATA_STORE picks for metadata (lib/repo).
// Upload, preview/download, deletion and the extraction pipeline all go through `files`.
import "server-only";
import fs from "node:fs/promises";
import { rmSync } from "node:fs";
import { Readable } from "node:stream";
import type { SupabaseClient } from "@supabase/supabase-js";
import { defaultStore } from "./env.ts";
import { deletePdf as deleteLocal, isId, pdfPath, savePdf } from "./db.ts";
import { RepoError } from "./repo/errors.ts";
import { deletePdf, downloadPdf, pdfKey, streamPdf, uploadPdf } from "./storage.ts";
import { checkAdminConfig } from "./supabase/admin.ts";
import { SUPABASE_URL } from "./supabase/config.ts";

/** Failures are RepoErrors with fixed messages: no paths, keys or provider text. */
export interface PdfFiles {
  /** Local: writes (overwrites) the file. Supabase: never overwrites; an existing object is a "conflict". */
  put(userId: string, docId: string, bytes: Buffer): Promise<void>;
  /** The PDF's bytes; "not_found" if absent. */
  get(userId: string, docId: string): Promise<Buffer>;
  /** The same bytes as a stream, without holding the whole file in memory; "not_found" etc. before any bytes. */
  stream(userId: string, docId: string): Promise<ReadableStream<Uint8Array>>;
  /** Idempotent: removing a missing PDF succeeds. */
  remove(userId: string, docId: string): Promise<void>;
}

// The local folder is keyed by document id only (as lib/db has always been); ownership is checked on the metadata.
async function local<T>(op: string, docId: string, fn: () => T | Promise<T>): Promise<T> {
  if (typeof docId !== "string" || !isId(docId)) throw new RepoError("validation", op);
  try {
    return await fn();
  } catch (e) {
    throw new RepoError((e as NodeJS.ErrnoException)?.code === "ENOENT" ? "not_found" : "unavailable", op);
  }
}

export const localFiles: PdfFiles = {
  put: (_userId, docId, bytes) =>
    local("files.put", docId, () => {
      try {
        savePdf(docId, bytes);
      } catch (e) {
        // A failed write may leave a partial file: remove this one path only, never anything else in the folder.
        try {
          rmSync(pdfPath(docId), { force: true });
        } catch {}
        throw e;
      }
    }),
  get: (_userId, docId) => local("files.get", docId, () => fs.readFile(pdfPath(docId))),
  // Opening first makes a missing file fail here (as "not_found"), not mid-response.
  stream: (_userId, docId) => local("files.stream", docId, async () => Readable.toWeb((await fs.open(pdfPath(docId))).createReadStream()) as ReadableStream<Uint8Array>),
  remove: (_userId, docId) => local("files.remove", docId, () => deleteLocal(docId)),
};

// The key is always built here from the two ids, never taken from a caller; pdfKey rejects non-UUIDs.
function key(op: string, userId: string, docId: string) {
  try {
    return pdfKey(userId, docId);
  } catch {
    throw new RepoError("validation", op);
  }
}

/** Supabase Storage adapter; `client` is for tests (default: the service-role admin client). */
export function createSupabaseFiles(client?: SupabaseClient): PdfFiles {
  return {
    put: async (userId, docId, bytes) => uploadPdf(key("files.put", userId, docId), bytes, client),
    get: async (userId, docId) => downloadPdf(key("files.get", userId, docId), client),
    stream: async (userId, docId) => streamPdf(key("files.stream", userId, docId), client),
    remove: async (userId, docId) => deletePdf(key("files.remove", userId, docId), client),
  };
}

export type PutOutcome = "invalid" | "conflict" | "config" | "ambiguous";

/**
 * What a failed put means for the caller. Storage-specific: isDefinitive is for database writes and does not apply.
 * Only "invalid" (rejected before storing: size, MIME, bad id) is known to have stored nothing. "conflict" means an
 * object already exists under that key. Anything unclassified (timeout, network, 5xx) may have stored the object.
 */
export function putOutcome(e: unknown): PutOutcome {
  const code = e instanceof RepoError ? e.code : undefined;
  return code === "validation" ? "invalid" : code === "conflict" ? "conflict" : code === "config" || code === "not_found" ? "config" : "ambiguous"; // not_found on upload = missing bucket
}

/** Same rules as selectRepo: "json" (default outside production only) = local folder; "supabase" = Storage; anything else throws. Never falls back. */
export function selectFiles(store = process.env.DATA_STORE || defaultStore(), serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY): PdfFiles {
  if (store === "json") return localFiles;
  if (store === "supabase") {
    checkAdminConfig(SUPABASE_URL, serviceKey);
    return createSupabaseFiles();
  }
  throw new RepoError("config", "select_files", undefined, 'DATA_STORE must be "json" or "supabase".');
}

export const files: PdfFiles = selectFiles();

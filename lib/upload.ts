// Upload queue rules shared by the browser (quick checks, duplicates) and the upload API (file-name cleanup).
// The server still re-validates every file's real contents; nothing here is trusted for that.

import type { Doc } from "./schema.ts";

/** Stored file name: safe characters only, never used as a path. Same rule the upload API applies. */
export const sanitizeFileName = (name: string) => name.replace(/[^\w .()-]/g, "_").slice(0, 120) || "document.pdf";

/**
 * ready: waiting to upload. duplicate: looks already uploaded; user can upload anyway. invalid: failed a browser check.
 * uploading / uploaded. rejected: the server refused this file (retrying won't help). failed: network or server error (retryable).
 */
export type ItemStatus = "ready" | "duplicate" | "invalid" | "uploading" | "uploaded" | "rejected" | "failed";
export type QueueItem = {
  key: string; name: string; size: number; status: ItemStatus; message?: string; id?: string;
  /** Informational quality notes (e.g. scanned pages). */
  notes?: string[];
};
export type UploadResult = { id?: string; error?: string; /** Server-side storage failure: retrying may work. */ retry?: boolean; notes?: string[] };
export type FileLike = { name: string; size: number; type: string; lastModified?: number };
export type Uploaded = { fileName: string; size: number; createdAt: string };

const sameFile = (a: { name: string; size: number }, b: { name: string; size: number }) => a.name === b.name && a.size === b.size;

/** Browser-side check before upload (photos are already PDFs by then: lib/photo.ts). Page count and real PDF structure are checked by the server. */
export function precheck(file: FileLike, maxMb: number): string | null {
  if (!/\.pdf$/i.test(file.name) && file.type !== "application/pdf") return "Can't read this file. Only PDF, JPG and PNG files can be uploaded.";
  if (file.size === 0) return "This file is empty.";
  if (file.size > maxMb * 1024 * 1024) return `Larger than the ${maxMb} MB limit.`;
  return null;
}

/** New queue entries for picked files, flagging browser-check failures and duplicates. */
export function queueFiles(queue: QueueItem[], files: FileLike[], maxMb: number, uploaded: Uploaded[], now = Date.now()): QueueItem[] {
  const added: QueueItem[] = [];
  files.forEach((f, i) => {
    const base = { key: `${now}-${i}-${f.name}`, name: f.name, size: f.size };
    const error = precheck(f, maxMb);
    if (error) return added.push({ ...base, status: "invalid", message: error });
    // Files already stored (uploaded) fall through to the "uploaded before" check, which allows "Upload anyway".
    const active = [...queue, ...added].filter((q) => !["invalid", "rejected", "uploaded"].includes(q.status));
    if (active.some((q) => sameFile(q, f))) return added.push({ ...base, status: "invalid", message: "Already in this list." });
    const before = uploaded.find((u) => sameFile({ name: u.fileName, size: u.size }, { name: sanitizeFileName(f.name), size: f.size }));
    if (before) return added.push({ ...base, status: "duplicate", message: `Looks like a file you uploaded on ${new Date(before.createdAt).toLocaleDateString("en-US", { dateStyle: "medium" })} (same name and size).` });
    added.push({ ...base, status: "ready" });
  });
  return added;
}

/** Applies the upload API's per-file results, which come back in the order the files were sent. */
export function applyResults(sent: string[], results: UploadResult[]): Map<string, Partial<QueueItem>> {
  return new Map(sent.map((key, i): [string, Partial<QueueItem>] => {
    const r = results[i];
    const notes = r?.notes ? { notes: r.notes } : {};
    if (r?.id) return [key, { status: "uploaded", id: r.id, message: undefined, ...notes }];
    if (r?.retry) return [key, { status: "failed", message: r.error ?? "The file couldn't be saved. Try again." }];
    return [key, { status: "rejected", message: r?.error ?? "The server didn't accept this file." }];
  }));
}

/** Extraction is over for this document, whatever the result. */
export const isFinal = (d: Pick<Doc, "status">) => d.status !== "queued" && d.status !== "processing";

/** The latest known state of each file, in upload order. A file missing from `fresh` keeps what was known. */
export const mergeDocs = <T extends { id: string }>(ids: string[], known: T[], fresh: T[]): T[] =>
  ids.flatMap((id) => fresh.find((d) => d.id === id) ?? known.find((d) => d.id === id) ?? []);

/** Wait between progress checks (one request per file): at most 150 requests a minute, half of LIMITS.api in lib/rate-limit.ts. */
export const pollDelay = (files: number) => Math.max(1500, files * 400);

// Checks and stores uploaded invoice files (PDFs, or photos turned into PDFs), shared by the upload API and emailed
// invoices. The caller queues `accepted` with startExtraction.
import "server-only";
import { randomUUID } from "node:crypto";
import { inspectPdf } from "./extract.ts";
import { isPhoto, photoPdfName, photoToPdf } from "./photo.ts";
import { holdSummary, needsConfirmation } from "./quality-messages.ts";
import { expiryFrom } from "./retention.ts";
import type { Doc } from "./schema.ts";
import { store } from "./store-upload.ts";
import { sanitizeFileName, type UploadResult } from "./upload.ts";

export type Incoming = { name: string; buf: Buffer; /** A fixed document id, when the sender may repeat a delivery. */ id?: string };

/** Each file is validated and quality-screened independently; files with quality warnings are stored "on_hold". */
export async function ingest(owner: string, retentionDays: number, files: Incoming[]) {
  const results: (UploadResult & { fileName: string })[] = [];
  const accepted: string[] = [];
  let misconfigured = false;
  for (const file of files) {
    let { buf } = file;
    const photo = isPhoto(buf);
    const fileName = sanitizeFileName(photo ? photoPdfName(file.name) : file.name);
    if (photo) {
      try {
        buf = Buffer.from(await photoToPdf(buf));
      } catch (e) {
        results.push({ fileName: sanitizeFileName(file.name), error: (e as Error).message });
        continue;
      }
    }
    const check = await inspectPdf(buf);
    if ("error" in check) {
      results.push({ fileName, error: check.error });
      continue;
    }
    const id = file.id ?? randomUUID();
    const at = new Date().toISOString();
    const held = needsConfirmation(check.quality);
    const doc: Doc = { id, userId: owner, fileName, size: buf.length, pages: check.pages, status: held ? "on_hold" : "queued", extractor: null, error: null, invoice: null, issues: [], quality: check.quality, createdAt: at, updatedAt: at, expiresAt: expiryFrom(Date.parse(at), retentionDays) };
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
  return { results, accepted, misconfigured };
}

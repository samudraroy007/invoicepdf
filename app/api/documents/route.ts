import { randomUUID } from "node:crypto";
import { after, NextResponse } from "next/server";
import { deletePdf, isId, listDocuments, mutate, savePdf } from "@/lib/db";
import { inspectPdf, MAX_FILES } from "@/lib/extract";
import { processMany, revalidateAll } from "@/lib/pipeline";
import { ownerId, unauthorized } from "@/lib/owner";
import { holdSummary, needsConfirmation } from "@/lib/quality-messages";
import type { Doc } from "@/lib/schema";
import { sanitizeFileName } from "@/lib/upload";

export async function GET() {
  const owner = await ownerId();
  return owner ? NextResponse.json(listDocuments(owner)) : unauthorized();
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

  const results: { fileName: string; id?: string; error?: string; hold?: { title: string; reasons: string[] }; notes?: string[] }[] = [];
  const accepted: string[] = [];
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
    savePdf(id, buf);
    const held = needsConfirmation(check.quality);
    const doc: Doc = { id, userId: owner, fileName, size: buf.length, pages: check.pages, status: held ? "on_hold" : "queued", extractor: null, error: null, invoice: null, issues: [], quality: check.quality, createdAt: at, updatedAt: at };
    mutate((db) => void db.documents.push(doc));
    if (!held) accepted.push(id);
    const notes = check.quality.warnings.filter((w) => w.level === "note").map((w) => w.message);
    results.push({ fileName, id, ...(held && { hold: holdSummary(check.quality)! }), ...(notes.length && { notes }) });
  }

  if (accepted.length) after(() => processMany(accepted));
  return NextResponse.json({ results }, { status: results.some((r) => r.id) ? 201 : 400 });
}

/** Bulk delete: { ids: string[] } */
export async function DELETE(req: Request) {
  const owner = await ownerId();
  if (!owner) return unauthorized();
  const body = await req.json().catch(() => null);
  const ids: string[] = Array.isArray(body?.ids) ? body.ids.filter((x: unknown) => typeof x === "string" && isId(x)) : [];
  const removed = mutate((db) => {
    const gone = db.documents.filter((d) => d.userId === owner && ids.includes(d.id)).map((d) => d.id);
    db.documents = db.documents.filter((d) => !gone.includes(d.id));
    if (gone.length) revalidateAll(db.documents, owner);
    return gone;
  });
  removed.forEach(deletePdf);
  return NextResponse.json({ removed: removed.length });
}

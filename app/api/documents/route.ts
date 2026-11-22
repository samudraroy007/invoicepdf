import { randomUUID } from "node:crypto";
import { after, NextResponse } from "next/server";
import { deletePdf, isId, listDocuments, mutate, savePdf } from "@/lib/db";
import { inspectPdf } from "@/lib/extract";
import { processMany, revalidateAll } from "@/lib/pipeline";
import type { Doc } from "@/lib/schema";

const MAX_FILES = Number(process.env.MAX_FILES_PER_UPLOAD ?? 50);

export function GET() {
  return NextResponse.json(listDocuments());
}

/** Multipart upload: field "files". Each file is validated independently. */
export async function POST(req: Request) {
  const files = (await req.formData()).getAll("files").filter((f): f is File => f instanceof File);
  if (!files.length) return NextResponse.json({ error: "No files uploaded" }, { status: 400 });
  if (files.length > MAX_FILES) return NextResponse.json({ error: `Upload at most ${MAX_FILES} files at once` }, { status: 400 });

  const results: { fileName: string; id?: string; error?: string }[] = [];
  const accepted: string[] = [];
  for (const file of files) {
    const fileName = file.name.replace(/[^\w .()-]/g, "_").slice(0, 120) || "document.pdf";
    const buf = Buffer.from(await file.arrayBuffer());
    const check = await inspectPdf(buf);
    if ("error" in check) {
      results.push({ fileName, error: check.error });
      continue;
    }
    const id = randomUUID();
    const at = new Date().toISOString();
    savePdf(id, buf);
    const doc: Doc = { id, fileName, size: buf.length, pages: check.pages, status: "queued", extractor: null, error: null, invoice: null, issues: [], createdAt: at, updatedAt: at };
    mutate((db) => void db.documents.push(doc));
    accepted.push(id);
    results.push({ fileName, id });
  }

  if (accepted.length) after(() => processMany(accepted));
  return NextResponse.json({ results }, { status: accepted.length ? 201 : 400 });
}

/** Bulk delete: { ids: string[] } */
export async function DELETE(req: Request) {
  const body = await req.json().catch(() => null);
  const ids: string[] = Array.isArray(body?.ids) ? body.ids.filter((x: unknown) => typeof x === "string" && isId(x)) : [];
  const removed = mutate((db) => {
    const gone = db.documents.filter((d) => ids.includes(d.id)).map((d) => d.id);
    db.documents = db.documents.filter((d) => !gone.includes(d.id));
    if (gone.length) revalidateAll(db.documents);
    return gone;
  });
  removed.forEach(deletePdf);
  return NextResponse.json({ removed: removed.length });
}

import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { isId } from "@/lib/db";
import { inspectPdf, MAX_FILES } from "@/lib/extract";
import { startExtraction } from "@/lib/jobs";
import { unauthorized, workspace } from "@/lib/owner";
import { repo } from "@/lib/repo";
import { logRepoError, toRepoError } from "@/lib/repo/errors";
import { expiryFrom } from "@/lib/retention";
import type { Doc } from "@/lib/schema";
import { store } from "@/lib/store-upload";
import { removePdfs } from "@/lib/sweep";
import { sanitizeFileName } from "@/lib/upload";

const addOnRequired = () => NextResponse.json({ error: "Bank statements are an add-on. Add it on the Plan and billing page." }, { status: 403 });

export async function GET() {
  const ws = await workspace();
  return ws ? NextResponse.json(await repo.listStatements(ws.ownerId)) : unauthorized();
}

/**
 * Multipart upload, field "files": bank statement PDFs (the add-on). Each is checked like an invoice upload, then
 * queued; quality warnings don't hold statements (the balance checks catch a bad read). Pages count against the plan.
 * shortcut: multipart only, so a file must fit the host's request body limit (statements are usually small); move to
 * direct uploads like invoices if larger statements are refused.
 */
export async function POST(req: Request) {
  const ws = await workspace();
  if (!ws) return unauthorized();
  if (!ws.bank) return addOnRequired();
  const owner = ws.ownerId;
  const files = (await req.formData()).getAll("files").filter((f): f is File => f instanceof File);
  if (!files.length) return NextResponse.json({ error: "No files uploaded" }, { status: 400 });
  if (files.length > MAX_FILES) return NextResponse.json({ error: `Upload at most ${MAX_FILES} files at once` }, { status: 400 });

  const results: { fileName: string; id?: string; error?: string; retry?: boolean }[] = [];
  const accepted: string[] = [];
  for (const file of files) {
    const fileName = sanitizeFileName(file.name);
    const buf = Buffer.from(await file.arrayBuffer());
    const check = await inspectPdf(buf);
    if ("error" in check) {
      results.push({ fileName, error: check.error });
      continue;
    }
    const at = new Date().toISOString();
    const doc: Doc = { id: randomUUID(), userId: owner, kind: "bank_statement", statement: null, fileName, size: buf.length, pages: check.pages, status: "queued",
      extractor: null, error: null, invoice: null, issues: [], quality: check.quality, createdAt: at, updatedAt: at, expiresAt: expiryFrom(Date.parse(at), ws.perks.retentionDays) };
    const failed = await store(doc, buf);
    if (failed) {
      results.push({ fileName, error: failed.error, ...(failed.retry && { retry: true }) });
      continue;
    }
    accepted.push(doc.id);
    results.push({ fileName, id: doc.id });
  }
  await startExtraction(owner, accepted, "bank_statement");
  return NextResponse.json({ results }, { status: results.some((r) => r.id) ? 201 : results.some((r) => r.retry) ? 503 : 400 });
}

/** DELETE {ids}: removes the workspace's statements among `ids` and their PDFs. */
export async function DELETE(req: Request) {
  const ws = await workspace();
  if (!ws) return unauthorized();
  const body = await req.json().catch(() => null);
  const mine = new Set((await repo.listStatements(ws.ownerId)).map((d) => d.id)); // never an invoice through this route
  const ids: string[] = Array.isArray(body?.ids) ? body.ids.filter((x: unknown) => typeof x === "string" && isId(x) && mine.has(x)) : [];
  try {
    const removed = await repo.deleteDocuments(ws.ownerId, ids);
    await removePdfs(ws.ownerId, removed);
    return NextResponse.json({ removed: removed.length });
  } catch (e) {
    logRepoError(toRepoError("delete_statements", e));
    return NextResponse.json({ error: "Statements couldn't be deleted right now. Try again shortly.", retry: true }, { status: 503 });
  }
}

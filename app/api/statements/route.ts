import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { isId } from "@/lib/db";
import { direct } from "@/lib/direct-upload";
import { inspectPdf, MAX_FILES } from "@/lib/extract";
import { files as pdfs } from "@/lib/files";
import { startExtraction } from "@/lib/jobs";
import { unauthorized, workspace, type Workspace } from "@/lib/owner";
import { repo } from "@/lib/repo";
import { logRepoError, toRepoError } from "@/lib/repo/errors";
import { expiryFrom } from "@/lib/retention";
import type { Doc } from "@/lib/schema";
import { store } from "@/lib/store-upload";
import { removePdfs } from "@/lib/sweep";
import { sanitizeFileName } from "@/lib/upload";
import { claimFinalize, getIntent, rejectIntent, releaseFinalize } from "@/lib/uploads";

const addOnRequired = () => NextResponse.json({ error: "Bank statements are an add-on. Add it on the Plan and billing page." }, { status: 403 });

export async function GET() {
  const ws = await workspace();
  return ws ? NextResponse.json(await repo.listStatements(ws.ownerId)) : unauthorized();
}

/** Checks one statement PDF and stores it as a new document; the caller queues it. */
async function add(ws: Workspace, name: string, buf: Buffer): Promise<{ fileName: string; id?: string; error?: string; retry?: boolean }> {
  const fileName = sanitizeFileName(name);
  const check = await inspectPdf(buf);
  if ("error" in check) return { fileName, error: check.error };
  const at = new Date().toISOString();
  const doc: Doc = { id: randomUUID(), userId: ws.ownerId, kind: "bank_statement", statement: null, fileName, size: buf.length, pages: check.pages, status: "queued",
    extractor: null, error: null, invoice: null, issues: [], quality: check.quality, createdAt: at, updatedAt: at, expiresAt: expiryFrom(Date.parse(at), ws.perks.retentionDays) };
  const failed = await store(doc, buf);
  return failed ? { fileName, error: failed.error, ...(failed.retry && { retry: true }) } : { fileName, id: doc.id };
}

/**
 * Bank statement PDFs (the add-on), checked like an invoice upload and then queued; quality warnings don't hold
 * statements (the balance checks catch a bad read). Pages count against the plan.
 * Multipart, field "files", or JSON { intentId } for a PDF already sent straight to Storage (POST /api/uploads), which is
 * how the app uploads on Supabase: hosts cap a request body at a few MB.
 */
export async function POST(req: Request) {
  const ws = await workspace();
  if (!ws) return unauthorized();
  if (!ws.bank) return addOnRequired();
  if (req.headers.get("content-type")?.startsWith("application/json")) return fromStorage(ws, (await req.json().catch(() => null))?.intentId);
  const files = ((await req.formData().catch(() => null))?.getAll("files") ?? []).filter((f): f is File => f instanceof File);
  if (!files.length) return NextResponse.json({ error: "No files uploaded" }, { status: 400 });
  if (files.length > MAX_FILES) return NextResponse.json({ error: `Upload at most ${MAX_FILES} files at once` }, { status: 400 });

  const results: Awaited<ReturnType<typeof add>>[] = [];
  for (const file of files) results.push(await add(ws, file.name, Buffer.from(await file.arrayBuffer())));
  await startExtraction(ws.ownerId, results.flatMap((r) => r.id ?? []), "bank_statement");
  return NextResponse.json({ results }, { status: results.some((r) => r.id) ? 201 : results.some((r) => r.retry) ? 503 : 400 });
}

/**
 * The upload intent only carries the bytes here: the statement is stored as its own document and the intent's copy is
 * dropped. An abandoned intent is deleted by the scheduled upload cleanup, like an invoice's.
 */
async function fromStorage(ws: Workspace, intentId: unknown) {
  const fail = (error: string, status: number, retry = false) => NextResponse.json({ error, ...(retry && { retry }) }, { status });
  const owner = ws.ownerId;
  if (!direct.client || typeof intentId !== "string" || !isId(intentId)) return fail("Not found", 404);
  try {
    const sb = direct.client();
    const intent = await getIntent(sb, owner, intentId);
    if (!intent) return fail("Not found", 404);
    // "finalized": the same PDF is already stored as an invoice. Its bytes are copied and that invoice is left alone.
    const temporary = intent.state !== "finalized";
    if (temporary) {
      const claim = await claimFinalize(sb, owner, intent.id);
      if (claim !== "claimed") return fail(claim === "busy" ? "This file is already being checked. Try again in a moment." : "Choose the file again.", 409, claim === "busy");
    }
    const result = await add(ws, intent.fileName, await pdfs.get(owner, intent.documentId));
    if (temporary && result.retry) await releaseFinalize(sb, owner, intent.id);
    else if (temporary) {
      await rejectIntent(sb, owner, intent.id);
      await pdfs.remove(owner, intent.documentId).catch(() => undefined); // cleanup repeats it if this fails
    }
    if (!result.id) return fail(result.error!, result.retry ? 503 : 422, result.retry);
    await startExtraction(owner, [result.id], "bank_statement");
    return NextResponse.json(result, { status: 201 });
  } catch (e) {
    logRepoError(toRepoError("statement_upload", e));
    await releaseFinalize(direct.client(), owner, intentId);
    return fail("The file couldn't be saved. Try again.", 503, true);
  }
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

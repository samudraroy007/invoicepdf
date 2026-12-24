import { NextResponse } from "next/server";
import { isId } from "@/lib/db";
import { MAX_FILES } from "@/lib/extract";
import { ingest } from "@/lib/ingest";
import { startExtraction } from "@/lib/jobs";
import { revalidateAll } from "@/lib/pipeline";
import { ownerId, unauthorized, workspace } from "@/lib/owner";
import { repo } from "@/lib/repo";
import { logRepoError, toRepoError } from "@/lib/repo/errors";
import { removePdfs } from "@/lib/sweep";

export async function GET() {
  const owner = await ownerId();
  return owner ? NextResponse.json(await repo.listDocuments(owner)) : unauthorized();
}

/**
 * Multipart upload: field "files" (PDF, JPG or PNG). Each file is validated and quality-screened independently.
 * Files with quality warnings are stored "on_hold" and extracted only after the user continues.
 */
export async function POST(req: Request) {
  const ws = await workspace();
  if (!ws) return unauthorized();
  const owner = ws.ownerId;
  const files = ((await req.formData().catch(() => null))?.getAll("files") ?? []).filter((f): f is File => f instanceof File);
  if (!files.length) return NextResponse.json({ error: "No files uploaded" }, { status: 400 });
  if (files.length > MAX_FILES) return NextResponse.json({ error: `Upload at most ${MAX_FILES} files at once` }, { status: 400 });

  const incoming = await Promise.all(files.map(async (f) => ({ name: f.name, buf: Buffer.from(await f.arrayBuffer()) })));
  const { results, accepted, misconfigured } = await ingest(owner, ws.perks.retentionDays, incoming);

  // One durable job per accepted document (Postgres), then return without waiting for extraction. A crash before the
  // enqueue leaves a document "queued" with no job; the stale sweep marks it failed for Reprocess after 15 minutes.
  await startExtraction(owner, accepted);
  const status = results.some((r) => r.id) ? 201 : misconfigured ? 500 : results.some((r) => r.retry) ? 503 : 400;
  return NextResponse.json({ results }, { status });
}

/** Bulk delete: { ids: string[] } */
export async function DELETE(req: Request) {
  const owner = await ownerId();
  if (!owner) return unauthorized();
  const body = await req.json().catch(() => null);
  const ids: string[] = Array.isArray(body?.ids) ? body.ids.filter((x: unknown) => typeof x === "string" && isId(x)) : [];
  let removed: string[];
  try {
    removed = await repo.deleteDocuments(owner, ids); // only ids the store confirms it removed
  } catch (e) {
    // e.g. 40P01 (deadlock victim) or 40001: the failed statement rolled back. Earlier chunks may already be gone.
    const err = toRepoError("delete_documents", e);
    logRepoError(err);
    return err.code === "conflict"
      ? NextResponse.json({ error: "Some documents were busy and weren't deleted. Try again.", retry: true }, { status: 409 })
      : NextResponse.json({ error: "Documents couldn't be deleted right now. Try again shortly.", retry: true }, { status: 503 });
  }
  try {
    // Separate step: a duplicate flag that pointed at a removed copy clears. If this fails, a stale flag stays until a later
    // write whose duplicate scope includes that document (an edit, extraction or delete in its supplier group).
    if (removed.length) await repo.updateDocuments(owner, (docs) => revalidateAll(docs, owner));
  } finally {
    // Not one transaction with the database delete: the removed documents' files go even if the re-check failed.
    await removePdfs(owner, removed);
  }
  return NextResponse.json({ removed: removed.length });
}

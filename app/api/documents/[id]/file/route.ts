import { files } from "@/lib/files";
import { ownerId, unauthorized } from "@/lib/owner";
import { repo } from "@/lib/repo";
import { logRepoError, RepoError } from "@/lib/repo/errors";

// Fixed texts only: provider messages, Storage keys and local paths never reach the response.
const fail = (status: number, text: string) => new Response(text, { status, headers: { "Cache-Control": "private, no-store" } });

export async function GET(_: Request, { params }: { params: Promise<{ id: string }> }) {
  const owner = await ownerId();
  if (!owner) return unauthorized();
  const { id } = await params;
  let doc, body: ReadableStream<Uint8Array>;
  try {
    doc = (await repo.getDocument(owner, id)) ?? (await repo.getStatement(owner, id)); // ownership is checked before any bytes are fetched
    if (!doc) return fail(404, "Not found");
    // Streamed, not buffered. The key/path is derived server-side from the two ids; no fallback between backends.
    body = await files.stream(owner, id);
  } catch (e) {
    if (!(e instanceof RepoError)) {
      console.error("[documents.file] unexpected error"); // the raw error may carry provider text or paths
      return fail(500, "The file could not be loaded.");
    }
    logRepoError(e);
    if (e.code === "not_found") return fail(404, "Not found");
    if (e.code === "unavailable") return fail(503, "File storage is temporarily unavailable. Try again shortly.");
    return fail(500, "The file could not be loaded.");
  }
  // No Content-Length: the length isn't known before streaming. A failure after this point can only cut the response short.
  return new Response(body, {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `inline; filename="${doc.fileName.replace(/"/g, "")}"`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

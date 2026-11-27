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
  let doc, bytes: Buffer;
  try {
    doc = await repo.getDocument(owner, id); // ownership is checked before any bytes are fetched
    if (!doc) return fail(404, "Not found");
    bytes = await files.get(owner, id); // the key/path is derived server-side from the two ids; no fallback between backends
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
  return new Response(new Uint8Array(bytes), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Length": String(bytes.byteLength),
      "Content-Disposition": `inline; filename="${doc.fileName.replace(/"/g, "")}"`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

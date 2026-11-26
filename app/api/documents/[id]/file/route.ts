import fs from "node:fs";
import { getDocument, pdfPath } from "@/lib/db";
import { ownerId, unauthorized } from "@/lib/owner";

export async function GET(_: Request, { params }: { params: Promise<{ id: string }> }) {
  const owner = await ownerId();
  if (!owner) return unauthorized();
  const { id } = await params;
  const doc = getDocument(owner, id); // ownership is checked before the file path is touched
  if (!doc || !fs.existsSync(pdfPath(id))) return new Response("Not found", { status: 404 });
  return new Response(fs.readFileSync(pdfPath(id)), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `inline; filename="${doc.fileName.replace(/"/g, "")}"`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

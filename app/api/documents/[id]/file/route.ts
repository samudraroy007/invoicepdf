import fs from "node:fs";
import { isId, pdfPath, read } from "@/lib/db";

export async function GET(_: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const doc = isId(id) && read().documents.find((d) => d.id === id);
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

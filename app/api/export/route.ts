import { randomUUID } from "node:crypto";
import { ownerId, unauthorized } from "@/lib/owner";
import { buildCsv, buildXlsx } from "@/lib/export";
import { repo } from "@/lib/repo";

/** GET /api/export?format=xlsx|csv&ids=a,b (no ids = every extracted document of the signed-in user) */
export async function GET(req: Request) {
  const owner = await ownerId();
  if (!owner) return unauthorized();
  const url = new URL(req.url);
  const format = url.searchParams.get("format") === "csv" ? "csv" : "xlsx";
  const ids = url.searchParams.get("ids")?.split(",").filter(Boolean);
  const docs = (await repo.listDocuments(owner))
    .filter((d) => d.invoice && (!ids || ids.includes(d.id)))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt)); // oldest first (stable sort), the row order exports always had
  if (!docs.length) return new Response("Nothing to export: no extracted documents selected.", { status: 400 });

  await repo.addExport({ id: randomUUID(), userId: owner, at: new Date().toISOString(), format, docIds: docs.map((d) => d.id) });

  const name = `invoices-${new Date().toISOString().slice(0, 10)}.${format}`;
  const headers = { "Content-Disposition": `attachment; filename="${name}"`, "Cache-Control": "no-store" };
  return format === "csv"
    ? new Response(buildCsv(docs), { headers: { ...headers, "Content-Type": "text/csv; charset=utf-8" } })
    : new Response(new Uint8Array(await buildXlsx(docs)), {
        headers: { ...headers, "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
      });
}

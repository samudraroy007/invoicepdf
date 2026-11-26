import { randomUUID } from "node:crypto";
import { mutate, read } from "@/lib/db";
import { ownerId, unauthorized } from "@/lib/owner";
import { buildCsv, buildXlsx } from "@/lib/export";

/** GET /api/export?format=xlsx|csv&ids=a,b (no ids = every extracted document of the signed-in user) */
export async function GET(req: Request) {
  const owner = await ownerId();
  if (!owner) return unauthorized();
  const url = new URL(req.url);
  const format = url.searchParams.get("format") === "csv" ? "csv" : "xlsx";
  const ids = url.searchParams.get("ids")?.split(",").filter(Boolean);
  const docs = read().documents.filter((d) => d.userId === owner && d.invoice && (!ids || ids.includes(d.id)));
  if (!docs.length) return new Response("Nothing to export: no extracted documents selected.", { status: 400 });

  mutate((db) => {
    db.exports.unshift({ id: randomUUID(), userId: owner, at: new Date().toISOString(), format, docIds: docs.map((d) => d.id) });
    const kept = new Map<string, number>(); // the newest 200 per user, so one user's exports never push out another's
    db.exports = db.exports.filter((e) => { const n = (kept.get(e.userId) ?? 0) + 1; kept.set(e.userId, n); return n <= 200; });
  });

  const name = `invoices-${new Date().toISOString().slice(0, 10)}.${format}`;
  const headers = { "Content-Disposition": `attachment; filename="${name}"`, "Cache-Control": "no-store" };
  return format === "csv"
    ? new Response(buildCsv(docs), { headers: { ...headers, "Content-Type": "text/csv; charset=utf-8" } })
    : new Response(new Uint8Array(await buildXlsx(docs)), {
        headers: { ...headers, "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
      });
}

import { buildStatementsCsv, buildStatementsXlsx } from "@/lib/export";
import { unauthorized, workspace } from "@/lib/owner";
import { repo } from "@/lib/repo";

/** GET /api/statements/export?format=xlsx|csv&ids=a,b (no ids = every read statement of the workspace) */
export async function GET(req: Request) {
  const ws = await workspace();
  if (!ws) return unauthorized();
  const url = new URL(req.url);
  const format = url.searchParams.get("format") === "csv" ? "csv" : "xlsx";
  const ids = url.searchParams.get("ids")?.split(",").filter(Boolean);
  const docs = (await repo.listStatements(ws.ownerId)).filter((d) => d.statement && (!ids || ids.includes(d.id))).reverse(); // oldest first
  if (!docs.length) return new Response("Nothing to export: no read statements selected.", { status: 400 });
  // Not added to the invoice export history: its "download again" reads invoices only.
  const name = `bank-statements-${new Date().toISOString().slice(0, 10)}.${format}`;
  const headers = { "Content-Disposition": `attachment; filename="${name}"`, "Cache-Control": "no-store" };
  return format === "csv"
    ? new Response(buildStatementsCsv(docs), { headers: { ...headers, "Content-Type": "text/csv; charset=utf-8" } })
    : new Response(new Uint8Array(await buildStatementsXlsx(docs)), { headers: { ...headers, "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" } });
}

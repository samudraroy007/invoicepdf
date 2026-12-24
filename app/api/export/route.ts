import { randomUUID } from "node:crypto";
import { unauthorized, upgradeRequired, workspace } from "@/lib/owner";
import { buildCsv, buildXlsx, buildTableXlsx } from "@/lib/export";
import { ACCOUNTING_FORMATS, templateCsv, templateTable, type AccountingFormat } from "@/lib/export-formats";
import { repo } from "@/lib/repo";
import { EXPORT_FORMATS, type ExportFormat } from "@/lib/schema";

const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/**
 * GET /api/export?format=…&ids=a,b (no ids = every extracted document of the workspace)
 * format: xlsx | csv (every plan) · tally | zoho | quickbooks | xero (integrations) · template&template=<id>&file=csv|xlsx (templates)
 */
export async function GET(req: Request) {
  const ws = await workspace();
  if (!ws) return unauthorized();
  const owner = ws.ownerId;
  const url = new URL(req.url);
  const asked = url.searchParams.get("format") ?? "xlsx";
  const format: ExportFormat = (EXPORT_FORMATS as readonly string[]).includes(asked) ? (asked as ExportFormat) : "xlsx";
  const accounting = Object.hasOwn(ACCOUNTING_FORMATS, format) ? ACCOUNTING_FORMATS[format as AccountingFormat] : null;
  if (accounting && !ws.perks.integrations) return upgradeRequired(`${accounting.label} export`);
  if (format === "template" && !ws.perks.templates) return upgradeRequired("Saved export templates");
  const template = format === "template" ? (await repo.listTemplates(owner)).find((t) => t.id === url.searchParams.get("template")) : null;
  if (format === "template" && !template) return new Response("That export template no longer exists.", { status: 404 });

  const ids = url.searchParams.get("ids")?.split(",").filter(Boolean);
  const docs = (await repo.listDocuments(owner))
    .filter((d) => d.invoice && (!ids || ids.includes(d.id)))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt)); // oldest first (stable sort), the row order exports always had
  if (!docs.length) return new Response("Nothing to export: no extracted documents selected.", { status: 400 });

  await repo.addExport({ id: randomUUID(), userId: owner, at: new Date().toISOString(), format, docIds: docs.map((d) => d.id) });

  const accounts = accounting || template ? await repo.listSupplierAccounts(owner) : undefined;
  const day = new Date().toISOString().slice(0, 10);
  const file = (name: string, type: string, body: BodyInit) =>
    new Response(body, { headers: { "Content-Disposition": `attachment; filename="${name}"`, "Cache-Control": "no-store", "Content-Type": type } });
  if (accounting) return file(`invoices-${format}-${day}.${accounting.ext}`, accounting.type, accounting.build(docs, accounts));
  if (template) {
    const clients = new Map((await repo.listClients(owner)).map((c) => [c.id, c.name]));
    const slug = template.name.replace(/[^\w-]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "template";
    if (url.searchParams.get("file") === "xlsx") return file(`${slug}-${day}.xlsx`, XLSX, new Uint8Array(await buildTableXlsx(template.name, templateTable(docs, template.columns, clients, accounts))));
    return file(`${slug}-${day}.csv`, "text/csv; charset=utf-8", templateCsv(docs, template.columns, clients, accounts));
  }
  return format === "csv"
    ? file(`invoices-${day}.csv`, "text/csv; charset=utf-8", buildCsv(docs))
    : file(`invoices-${day}.xlsx`, XLSX, new Uint8Array(await buildXlsx(docs)));
}

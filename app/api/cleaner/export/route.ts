import { NextResponse } from "next/server";
import { buildCleanXlsx, MAX_COLS, MAX_ROWS, MAX_SHEETS } from "@/lib/cleaner/parse";
import { outName } from "@/lib/cleaner/session";
import { sanitizeFileName } from "@/lib/upload";

type Body = { fileName?: unknown; sheets?: unknown };
const isTable = (x: unknown): x is string[][] => Array.isArray(x) && x.every((r) => Array.isArray(r) && r.length <= MAX_COLS && r.every((c) => typeof c === "string"));

/**
 * POST { fileName, sheets: [{ name, rows: string[][] }] } → cleaned .xlsx (one worksheet per sheet, header first).
 * The browser sends the cleaned tables it rebuilt from the original + its actions; nothing is stored or overwritten.
 */
export async function POST(req: Request) {
  const body = (await req.json().catch(() => null)) as Body | null;
  const sheets = Array.isArray(body?.sheets) ? body.sheets : null;
  const valid = sheets && sheets.length > 0 && sheets.length <= MAX_SHEETS
    && sheets.every((s) => s && typeof s.name === "string" && isTable(s.rows))
    && sheets.reduce((n, s) => n + Math.max(0, s.rows.length - 1), 0) <= MAX_ROWS;
  if (!valid) return NextResponse.json({ error: "Nothing to export, or the data is not a valid set of sheets." }, { status: 400 });

  // Excel rejects duplicate sheet names; names can collide after the 31-character cut.
  const used = new Set<string>();
  const named = (sheets as { name: string; rows: string[][] }[]).map((s, i) => {
    let name = s.name.replace(/[\\/?*[\]:]/g, " ").slice(0, 31).trim() || `Sheet${i + 1}`;
    if (used.has(name.toLowerCase())) name = `${name.slice(0, 27)} (${i + 1})`;
    used.add(name.toLowerCase());
    return { name, rows: s.rows };
  });
  const file = outName(sanitizeFileName(typeof body?.fileName === "string" ? body.fileName : ""), "cleaned", "xlsx");
  return new Response(new Uint8Array(await buildCleanXlsx(named)), {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="${file}"`,
      "Cache-Control": "no-store",
    },
  });
}

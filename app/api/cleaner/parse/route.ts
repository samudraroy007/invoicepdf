import { NextResponse } from "next/server";
import { analyzeWorkbook, summarize } from "@/lib/cleaner/analyze";
import { CLEANER_MAX_MB, readSpreadsheet } from "@/lib/cleaner/parse";
import { sanitizeFileName } from "@/lib/upload";

/**
 * Multipart upload: field "file" (CSV or XLSX). Nothing is stored: the parsed workbook and its findings go back to the
 * browser, which keeps the original and the user's changes. Limits and content checks live in readSpreadsheet.
 */
export async function POST(req: Request) {
  const form = await req.formData().catch(() => null);
  const file = form?.get("file");
  if (!(file instanceof File)) return NextResponse.json({ error: "No file uploaded." }, { status: 400 });
  if (!/\.(csv|xlsx)$/i.test(file.name)) return NextResponse.json({ error: "Only CSV and .xlsx files are supported." }, { status: 415 });
  if (file.size > CLEANER_MAX_MB * 1024 * 1024) return NextResponse.json({ error: `Larger than the ${CLEANER_MAX_MB} MB limit.` }, { status: 413 });

  const result = await readSpreadsheet(Buffer.from(await file.arrayBuffer()), sanitizeFileName(file.name));
  if ("error" in result) return NextResponse.json(result, { status: 422 });
  const findings = analyzeWorkbook(result.workbook);
  return NextResponse.json({ workbook: result.workbook, findings, summary: summarize(findings) });
}

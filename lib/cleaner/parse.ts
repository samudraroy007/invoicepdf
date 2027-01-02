// Reads and writes spreadsheets in the browser, so no host's request size limit applies. Decides the format from the bytes, not the file name.
// Nothing is executed: formulas are read as their last calculated values and macros are never loaded.
import ExcelJS from "exceljs";
import { parseCsv, detectDelimiter } from "./csv.ts";
import { sheetFromRows, type Sheet, type Workbook } from "./model.ts";

export const CLEANER_MAX_MB = 10;
export const MAX_SHEETS = 20;
export const MAX_ROWS = 50_000; // per workbook
export const MAX_COLS = 200;

const isZip = (b: Uint8Array) => b.length > 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;
const isOle = (b: Uint8Array) => b.length > 8 && b[0] === 0xd0 && b[1] === 0xcf && b[2] === 0x11 && b[3] === 0xe0; // legacy .xls / encrypted workbooks

/** "B3" → zero-based { row: 2, col: 1 }. */
const ref = (a1: string) => {
  const [, letters, digits] = a1.match(/^([A-Z]+)(\d+)$/) ?? ["", "A", "1"];
  return { row: Number(digits) - 1, col: [...letters].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1 };
};

const iso = (d: Date) => (d.getUTCHours() || d.getUTCMinutes() || d.getUTCSeconds() ? d.toISOString().slice(0, 19).replace("T", " ") : d.toISOString().slice(0, 10));

/** A cell as the text a user sees. Formulas give their cached result; rich text and links give their text. */
function text(v: ExcelJS.CellValue, notes: Set<string>): string {
  if (v === null || v === undefined) return "";
  if (v instanceof Date) return iso(v);
  if (typeof v !== "object") return String(v);
  if ("formula" in v || "sharedFormula" in v) {
    notes.add("Formulas were read as their last calculated values. The cleaned file contains values, not formulas.");
    const r = (v as ExcelJS.CellFormulaValue).result;
    return r === undefined || r === null ? "" : typeof r === "object" && "error" in r ? String(r.error) : text(r as ExcelJS.CellValue, notes);
  }
  if ("richText" in v) return v.richText.map((t) => t.text).join("");
  if ("hyperlink" in v) return String((v as ExcelJS.CellHyperlinkValue).text ?? "");
  if ("error" in v) return String(v.error);
  return "";
}

export type ParseResult = { workbook: Workbook } | { error: string };

export async function readSpreadsheet(buf: Uint8Array, fileName: string): Promise<ParseResult> {
  if (!buf.length) return { error: "This file is empty." };
  if (buf.length > CLEANER_MAX_MB * 1024 * 1024) return { error: `Larger than the ${CLEANER_MAX_MB} MB limit.` };
  const ext = fileName.toLowerCase().split(".").pop();
  const notes = new Set<string>();
  let sheets: Sheet[];

  if (isOle(buf)) return { error: "This is an old Excel (.xls) or password-protected workbook. Save it as .xlsx or CSV without a password, then upload it again." };
  if (isZip(buf)) {
    if (ext === "csv") return { error: "The file is named .csv but contains a workbook. Rename it to .xlsx, or export it as CSV." };
    // Zip directory entries are stored as plain text, so a macro project is visible without unpacking it.
    if (new TextDecoder("latin1").decode(buf).includes("vbaProject.bin")) return { error: "Macro-enabled workbooks aren't accepted. Save a copy as a regular .xlsx (without macros) and upload that." };
    const wb = new ExcelJS.Workbook();
    try { await wb.xlsx.load(buf as unknown as ArrayBuffer); } catch { return { error: "This workbook couldn't be read. It may be damaged, or not an .xlsx file." }; }
    const worksheets = wb.worksheets.filter((w) => w.state !== "veryHidden");
    if (!worksheets.length) return { error: "This workbook has no sheets." };
    if (worksheets.length > MAX_SHEETS) return { error: `This workbook has ${worksheets.length} sheets. The limit is ${MAX_SHEETS}.` };
    sheets = [];
    for (const ws of worksheets) {
      if (ws.columnCount > MAX_COLS) return { error: `Sheet "${ws.name}" has ${ws.columnCount} columns. The limit is ${MAX_COLS}.` };
      const raw: string[][] = [];
      ws.eachRow({ includeEmpty: true }, (row, n) => {
        const vals = (row.values as ExcelJS.CellValue[]).slice(1); // ExcelJS rows are 1-based
        raw[n - 1] = vals.map((v) => text(v, notes));
      });
      for (let i = 0; i < raw.length; i++) raw[i] ??= [];
      const merges = (ws.model as unknown as { merges?: string[] }).merges ?? [];
      // ExcelJS repeats a merged range's value in every cell of it; keep it only in the top-left cell, as Excel shows it.
      for (const m of merges) {
        const [a, b = a] = m.split(":").map(ref);
        for (let r = a.row; r <= b.row; r++) for (let c = a.col; c <= b.col; c++) if ((r !== a.row || c !== a.col) && raw[r]) raw[r][c] = "";
      }
      if (ws.state === "hidden") notes.add(`Sheet "${ws.name}" is hidden in the workbook; it is included here.`);
      sheets.push(sheetFromRows(ws.name, raw, merges));
    }
    notes.add("Cell formatting, comments, charts, images and data validation are not kept in the cleaned file.");
  } else {
    if (ext === "xlsx" || ext === "xlsm" || ext === "xls") return { error: "The file is named like a workbook but isn't one. It may be damaged; try exporting it again." };
    if (buf.subarray(0, 8192).includes(0)) return { error: "This doesn't look like a CSV or .xlsx file." };
    let csv: string;
    try { csv = new TextDecoder("utf-8", { fatal: true }).decode(buf); }
    catch { csv = new TextDecoder("windows-1252").decode(buf); notes.add("The file wasn't UTF-8, so it was read as Windows (Western) text. Check accented characters."); }
    const delimiter = detectDelimiter(csv);
    if (delimiter !== ",") notes.add(`Columns are separated by ${delimiter === ";" ? "semicolons" : "tabs"}. The cleaned CSV uses commas.`);
    const raw = parseCsv(csv, delimiter);
    if (raw.length && Math.max(...raw.map((r) => r.length)) > MAX_COLS) return { error: `This file has more than ${MAX_COLS} columns.` };
    sheets = [sheetFromRows(fileName.replace(/\.[^.]+$/, "") || "Sheet1", raw, [], true)];
  }

  const total = sheets.reduce((n, s) => n + s.rows.length, 0);
  if (total > MAX_ROWS) return { error: `This file has ${total.toLocaleString("en-US")} rows. The limit is ${MAX_ROWS.toLocaleString("en-US")}.` };
  if (!sheets.some((s) => s.columns.length)) return { error: "No data found in this file." };
  return { workbook: { fileName, size: buf.length, format: isZip(buf) ? "xlsx" : "csv", sheets, notes: [...notes] } };
}

/** Cleaned workbook as .xlsx: one worksheet per sheet, header styled like the invoice exports. Values only. */
export async function buildCleanXlsx(sheets: { name: string; rows: string[][] }[]): Promise<Uint8Array<ArrayBuffer>> {
  const wb = new ExcelJS.Workbook();
  wb.creator = "InvoicePulls";
  // Excel rejects some characters and duplicate sheet names; names can collide after the 31-character cut.
  const used = new Set<string>();
  for (const [at, s] of sheets.entries()) {
    let name = s.name.replace(/[\\/?*[\]:]/g, " ").slice(0, 31).trim() || `Sheet${at + 1}`;
    if (used.has(name.toLowerCase())) name = `${name.slice(0, 27)} (${at + 1})`;
    used.add(name.toLowerCase());
    const ws = wb.addWorksheet(name, { views: [{ state: "frozen", ySplit: 1 }] });
    s.rows.forEach((r, i) => ws.addRow(i === 0 ? r : r.map(typed)));
    ws.getRow(1).font = { bold: true };
    ws.getRow(1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF1F0FD" } };
    ws.eachRow((row) => row.eachCell((c) => { if (c.value instanceof Date) c.numFmt = "yyyy-mm-dd"; }));
  }
  return new Uint8Array(await wb.xlsx.writeBuffer());
}

/** Plain numbers and ISO dates become real numbers/dates; codes like "00123" stay text so leading zeros survive. */
function typed(v: string): string | number | Date {
  if (/^-?(0|[1-9]\d{0,14})(\.\d+)?$/.test(v)) return Number(v);
  if (/^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v))) return new Date(`${v}T00:00:00Z`);
  return v;
}

// Browser-side cleaner session helpers: turning a reviewed finding into an action, and building the downloads.
// Pure functions over the existing model/report, so the page and the tests share them.
import type { Finding } from "./analyze.ts";
import { toCsv } from "./csv.ts";
import { sheetTable, type Action, type Sheet, type Workbook } from "./model.ts";
import { REPORT_HEADER, reportRows } from "./report.ts";

/** What the user picked on a finding: rows to remove (choose: "rows") or typed values by "row:col" (choose: "cells"). */
export type Picks = { rows?: number[]; cells?: Record<string, string> };
export const cellKey = (row?: number, col?: number) => `${row}:${col}`;

/** The action for a finding, or null when the user picked nothing to change. */
export function fixAction(f: Finding, picks: Picks, id: string): Action | null {
  if (f.choose === "rows") {
    const rows = picks.rows ?? [];
    return rows.length ? { id, findingId: f.id, kind: "removeRows", label: `Removed ${rows.length} selected row${rows.length === 1 ? "" : "s"}`, sheet: f.sheet, rows } : null;
  }
  if (f.choose === "cells") {
    const cells = f.cells.flatMap((c) => {
      const to = picks.cells?.[cellKey(c.row, c.col)];
      return c.row !== undefined && c.col !== undefined && to !== undefined && to !== c.value ? [{ row: c.row, col: c.col, from: c.value, to }] : [];
    });
    return cells.length ? { id, findingId: f.id, kind: "setCells", label: `Changed ${cells.length} value${cells.length === 1 ? "" : "s"}`, sheet: f.sheet, cells } : null;
  }
  return f.fix ? ({ ...f.fix, id, findingId: f.id } as Action) : null;
}

/** Default picks: rows the analysis marked for removal (the later copies of exact duplicates). */
export const defaultPicks = (f: Finding): Picks => (f.choose === "rows" ? { rows: f.cells.filter((c) => c.remove && c.row !== undefined).map((c) => c.row!) } : {});

export const cleanedCsv = (s: Sheet) => toCsv(sheetTable(s));
export const reportCsv = (original: Workbook, findings: Finding[], actions: readonly Action[], dismissed: ReadonlySet<string>) =>
  toCsv([REPORT_HEADER, ...reportRows(original, findings, actions, dismissed)]);

/** "q3 sales.xlsx" → "q3 sales-cleaned.xlsx": downloads never reuse the uploaded name. */
export const outName = (fileName: string, suffix: string, ext: string) => `${fileName.replace(/\.[^.]+$/, "") || "spreadsheet"}-${suffix}.${ext}`;

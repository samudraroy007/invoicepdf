// Issue log and downloadable issue report, derived from the findings and the user's actions (so undo updates it).
import type { Finding } from "./analyze.ts";
import type { Action, Workbook } from "./model.ts";

export type Resolution = "Fixed" | "Dismissed" | "Open";

export function resolution(f: Finding, actions: readonly Action[], dismissed: ReadonlySet<string>): Resolution {
  if (actions.some((a) => a.findingId === f.id)) return "Fixed";
  return dismissed.has(f.id) ? "Dismissed" : "Open";
}

const CATEGORY = { duplicates: "Duplicates", missing: "Missing values", format: "Formatting", invalid: "Invalid or suspicious", structure: "Structure" } as const;
const SEVERITY = { error: "Error", warning: "Warning", info: "Information" } as const;
export const categoryLabel = (c: Finding["category"]) => CATEGORY[c];
export const severityLabel = (s: Finding["severity"]) => SEVERITY[s];

/** What happened to one affected cell or row, in words ("" when nothing was applied to it). */
function applied(f: Finding, cell: Finding["cells"][number], actions: readonly Action[]): string {
  for (const a of [...actions].reverse()) {
    if (a.sheet !== f.sheet) continue;
    if (a.kind === "removeRows" && cell.row !== undefined && a.rows.includes(cell.row)) return "Row removed";
    if (a.kind === "removeColumns" && cell.col !== undefined && cell.row === undefined && a.cols.includes(cell.col)) return "Column removed";
    if (a.kind === "renameColumns" && cell.row === undefined && cell.col !== undefined) { const r = a.names.find((x) => x.idx === cell.col); if (r) return `Renamed to "${r.to}"`; }
    if (a.kind === "setCells") { const c = a.cells.find((x) => x.row === cell.row && x.col === cell.col); if (c) return c.to === "" ? "Cleared" : `Changed to "${c.to}"`; }
  }
  return "";
}

export const REPORT_HEADER = ["Sheet", "Category", "Severity", "Issue", "Row", "Column", "Original value", "Explanation", "Applied change", "Resolution"];

/** One line per affected cell or row. Row numbers refer to the uploaded file (header = row 1). */
export function reportRows(wb: Workbook, findings: Finding[], actions: readonly Action[], dismissed: ReadonlySet<string>): string[][] {
  const colName = (sheet: string, idx?: number) => (idx === undefined ? "" : wb.sheets.find((s) => s.name === sheet)?.columns.find((c) => c.idx === idx)?.name ?? "");
  return findings.flatMap((f) => {
    const status = resolution(f, actions, dismissed);
    return f.cells.map((c) => {
      const change = applied(f, c, actions);
      return [f.sheet, categoryLabel(f.category), severityLabel(f.severity), f.title, c.row === undefined ? "" : String(c.row), f.column ?? colName(f.sheet, c.col),
        c.value, c.note ? `${f.explanation} ${c.note}.` : f.explanation, change, change ? "Fixed" : status === "Fixed" ? "Kept" : status];
    });
  });
}

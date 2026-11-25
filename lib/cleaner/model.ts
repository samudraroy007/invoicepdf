// Spreadsheet cleaner data model. Pure functions, safe in the browser and on the server.
// The uploaded workbook is frozen; the cleaned version is always rebuilt by replaying the user's actions on it,
// so the original can't be modified and any action can be undone exactly.

/** Column identity is its position in the uploaded sheet, so later renames/removals never shift references. */
export type Column = { idx: number; name: string };
/** n is the row number in the uploaded file (the header is row 1), kept through removals for reporting. */
export type Row = { n: number; cells: string[] };
export type Sheet = {
  name: string;
  columns: Column[];
  rows: Row[];
  /** Original rows whose field count differs from the header (CSV only). */
  ragged: { n: number; count: number }[];
  /** Merged ranges like "A1:C1" (XLSX only). Their value sits in the top-left cell; the rest are empty. */
  merges: string[];
};
export type Workbook = {
  fileName: string;
  size: number;
  format: "csv" | "xlsx";
  sheets: Sheet[];
  /** Workbook features that were dropped when reading (formulas → values, macros, …), for the user to see. */
  notes: string[];
};

export type CellChange = { row: number; col: number; from: string; to: string };
export type Action =
  | { id: string; findingId?: string; label: string; sheet: string; kind: "removeRows"; rows: number[] }
  | { id: string; findingId?: string; label: string; sheet: string; kind: "removeColumns"; cols: number[] }
  | { id: string; findingId?: string; label: string; sheet: string; kind: "setCells"; cells: CellChange[] }
  | { id: string; findingId?: string; label: string; sheet: string; kind: "renameColumns"; names: { idx: number; from: string; to: string }[] };

const deepFreeze = <T>(o: T): T => {
  if (o && typeof o === "object" && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
};
/** Freezes the uploaded workbook: any accidental write throws (strict mode) instead of changing the original. */
export const freezeOriginal = (wb: Workbook) => deepFreeze(wb);

/** The cleaned workbook: a fresh copy of the original with the actions applied in order. Never mutates its input. */
export function applyActions(original: Workbook, actions: readonly Action[]): Workbook {
  const sheets = original.sheets.map((s) => ({ ...s, columns: s.columns.map((c) => ({ ...c })), rows: s.rows.map((r) => ({ n: r.n, cells: [...r.cells] })) }));
  for (const a of actions) {
    const s = sheets.find((x) => x.name === a.sheet);
    if (!s) continue;
    if (a.kind === "removeRows") { const gone = new Set(a.rows); s.rows = s.rows.filter((r) => !gone.has(r.n)); }
    if (a.kind === "removeColumns") { const gone = new Set(a.cols); s.columns = s.columns.filter((c) => !gone.has(c.idx)); }
    if (a.kind === "renameColumns") for (const r of a.names) { const c = s.columns.find((x) => x.idx === r.idx); if (c) c.name = r.to; }
    if (a.kind === "setCells")
      for (const ch of a.cells) { const r = s.rows.find((x) => x.n === ch.row); if (r) r.cells[ch.col] = ch.to; } // removed rows are skipped
  }
  return { ...original, sheets };
}

/** Header + rows as plain values, in the sheet's current column order. */
export const sheetTable = (s: Sheet): string[][] => [s.columns.map((c) => c.name), ...s.rows.map((r) => s.columns.map((c) => r.cells[c.idx] ?? ""))];

/** Builds a sheet from raw rows; the first non-empty row is the header. */
export function sheetFromRows(name: string, raw: string[][], merges: string[] = [], checkRagged = false): Sheet {
  const start = raw.findIndex((r) => r.some((c) => c.trim() !== ""));
  if (start < 0) return { name, columns: [], rows: [], ragged: [], merges };
  const width = Math.max(...raw.map((r) => r.length));
  const header = raw[start];
  const columns = Array.from({ length: width }, (_, idx) => ({ idx, name: header[idx] ?? "" }));
  const rows = raw.slice(start + 1).map((cells, k) => ({ n: start + k + 2, cells: Array.from({ length: width }, (_, i) => cells[i] ?? "") }));
  const ragged = checkRagged
    ? raw.slice(start + 1).flatMap((cells, k) => (cells.length !== header.length && !(cells.length === 1 && cells[0] === "") ? [{ n: start + k + 2, count: cells.length }] : []))
    : [];
  return { name, columns, rows, ragged, merges };
}

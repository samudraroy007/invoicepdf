// Deterministic data-quality checks for an uploaded spreadsheet. Rules only: no AI, no confidence scores.
// Findings describe the ORIGINAL data; fixes are suggestions the user applies (or not) as actions.
import type { Action, Sheet, Workbook } from "./model.ts";
import { dateOrder, plainAmount, readAmount, readDate, toIsoDate } from "./values.ts";

export type Severity = "error" | "warning" | "info";
export type Category = "duplicates" | "missing" | "format" | "invalid" | "structure";
/** One affected cell or row. row = row number in the uploaded file; col = column position in it. */
export type Affected = { row?: number; col?: number; value: string; suggestion?: string; note?: string; group?: number; remove?: boolean };
type DistOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type Fix = DistOmit<Action, "id" | "findingId">;
export type Finding = {
  id: string; sheet: string; category: Category; severity: Severity; title: string; explanation: string;
  column?: string; cells: Affected[];
  fix?: Fix;
  /** "rows": the user picks which rows to remove. "cells": the user types replacement values. */
  choose?: "rows" | "cells";
};

export type Role = "id" | "invoice" | "party" | "date" | "amount" | "email" | null;

const key = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
const blank = (s: string | undefined) => !s || s.trim() === "";
const share = (n: number, of: number) => (of ? n / of : 0);
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/** What a column holds, from its header first and its values second. */
export function columnRole(name: string, values: string[]): Role {
  const h = name.trim().toLowerCase();
  const filled = values.filter((v) => !blank(v));
  if (/e-?mail/.test(h)) return "email";
  if (/date|\bday\b|posted|period/.test(h)) return "date";
  if (/^invoice$|invoice\s*(no|num|number|#|id)|inv[\s_.]*(no|#|num)/.test(h)) return "invoice";
  if (/(^|[\s_])(id|ref|reference|txn|transaction)([\s_#]|$)|_id$|^id$|transaction\s*(id|no|number)/.test(h)) return "id";
  if (/amount|total|price|cost|debit|credit|balance|value|\bnet\b|gross|\btax\b|subtotal|\bfee|\bpaid\b|\bdue\b/.test(h) && !/rate|%|qty|quantity|date/.test(h)) return "amount";
  if (/supplier|vendor|customer|client|payee|payer|merchant|company|counterparty|\bname\b/.test(h)) return "party";
  if (filled.length >= 3 && share(filled.filter((v) => readDate(v)).length, filled.length) >= 0.8) return "date";
  if (filled.length >= 3 && share(filled.filter((v) => EMAIL.test(v.trim())).length, filled.length) >= 0.8) return "email";
  return null;
}

const ROLE_LABEL: Record<Exclude<Role, null>, string> = { id: "ID", invoice: "invoice number", party: "name", date: "date", amount: "amount", email: "email" };
const TIDY_KEEP = /^[A-Z0-9]{2,4}$/; // ID, VAT, GST, USD stay upper case

/** "  invoice_date " → "Invoice Date"; short all-caps words (ID, VAT) are kept. */
export const tidyName = (n: string) =>
  n.trim().replace(/[_]+/g, " ").replace(/\s+/g, " ")
    .split(" ").map((w) => (TIDY_KEEP.test(w) ? w : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())).join(" ");

const letter = (i: number): string => (i >= 26 ? letter(Math.floor(i / 26) - 1) : "") + String.fromCharCode(65 + (i % 26));

export function analyzeSheet(s: Sheet): Finding[] {
  const out: Finding[] = [];
  const add = (f: Omit<Finding, "id" | "sheet">, rule: string, col?: number) => {
    if (f.cells.length) out.push({ ...f, id: `${s.name}|${rule}|${col ?? ""}`, sheet: s.name });
  };
  const cols = s.columns;
  const name = (idx: number) => cols.find((c) => c.idx === idx)?.name.trim() || `Column ${letter(idx)}`;
  const emptyRow = (r: { cells: string[] }) => cols.every((c) => blank(r.cells[c.idx]));
  const rows = s.rows.filter((r) => !emptyRow(r));
  const emptyCols = cols.filter((c) => rows.every((r) => blank(r.cells[c.idx])));
  const live = cols.filter((c) => !emptyCols.includes(c));
  const values = (idx: number) => rows.map((r) => r.cells[idx] ?? "");
  const roles = new Map(live.map((c) => [c.idx, columnRole(c.name, values(c.idx))]));
  const first = (role: Role) => live.find((c) => roles.get(c.idx) === role)?.idx;

  // ── Structure ──────────────────────────────────────────────
  const emptyRows = s.rows.filter(emptyRow);
  add({ category: "structure", severity: "info", title: "Empty rows", explanation: "These rows have no values in any column.",
    cells: emptyRows.map((r) => ({ row: r.n, value: "" })), fix: { kind: "removeRows", label: "Remove empty rows", sheet: s.name, rows: emptyRows.map((r) => r.n) } }, "empty-rows");
  add({ category: "structure", severity: "info", title: "Empty columns", explanation: "These columns have no values in any row.",
    cells: emptyCols.map((c) => ({ col: c.idx, value: c.name })), fix: { kind: "removeColumns", label: "Remove empty columns", sheet: s.name, cols: emptyCols.map((c) => c.idx) } }, "empty-cols");

  const unnamed = live.filter((c) => blank(c.name));
  add({ category: "structure", severity: "warning", title: "Columns without a name", explanation: "These columns have values but no header. Imports usually need a name for every column.",
    cells: unnamed.map((c) => ({ col: c.idx, value: "", suggestion: `Column ${letter(c.idx)}` })),
    fix: { kind: "renameColumns", label: "Name them by column letter", sheet: s.name, names: unnamed.map((c) => ({ idx: c.idx, from: c.name, to: `Column ${letter(c.idx)}` })) } }, "unnamed");

  const seen = new Map<string, number>();
  const dupNames = cols.filter((c) => !blank(c.name)).flatMap((c) => {
    const k = key(c.name), n = (seen.get(k) ?? 0) + 1;
    seen.set(k, n);
    return n > 1 ? [{ c, to: `${c.name.trim()} (${n})` }] : [];
  });
  add({ category: "structure", severity: "warning", title: "Duplicate column names", explanation: "More than one column has the same name, so imports and lookups can pick the wrong one.",
    cells: dupNames.map(({ c, to }) => ({ col: c.idx, value: c.name, suggestion: to })),
    fix: { kind: "renameColumns", label: "Number the repeated names", sheet: s.name, names: dupNames.map(({ c, to }) => ({ idx: c.idx, from: c.name, to })) } }, "dup-names");

  const untidy = cols.filter((c) => !blank(c.name) && tidyName(c.name) !== c.name && !dupNames.some((d) => d.c === c));
  add({ category: "format", severity: "info", title: "Column names written inconsistently", explanation: "Some headers have extra spaces, underscores or mixed capitalisation. Tidy names make the file easier to import.",
    cells: untidy.map((c) => ({ col: c.idx, value: c.name, suggestion: tidyName(c.name) })),
    fix: { kind: "renameColumns", label: "Tidy column names", sheet: s.name, names: untidy.map((c) => ({ idx: c.idx, from: c.name, to: tidyName(c.name) })) } }, "tidy-names");

  add({ category: "structure", severity: "warning", title: "Rows with a different number of fields", explanation: `The header has ${cols.length} fields but these rows don't. Values may have shifted into the wrong columns, often from an unquoted comma.`,
    cells: s.ragged.map((r) => ({ row: r.n, value: `${r.count} fields` })) }, "ragged");
  add({ category: "structure", severity: "info", title: "Merged cells", explanation: "Merged cells are split: the value stays in the top-left cell and the other cells are empty. The cleaned file has no merged cells.",
    cells: s.merges.map((m) => ({ value: m })) }, "merges");

  // ── Duplicates ─────────────────────────────────────────────
  const rowKey = (r: { cells: string[] }) => live.map((c) => r.cells[c.idx] ?? "").join("\u0001");
  const groups = (by: (r: (typeof rows)[number]) => string | null) => {
    const m = new Map<string, typeof rows>();
    for (const r of rows) { const k = by(r); if (k !== null) m.set(k, [...(m.get(k) ?? []), r]); }
    return [...m.values()].filter((g) => g.length > 1);
  };
  const preview = (r: { cells: string[] }) => live.slice(0, 4).map((c) => r.cells[c.idx]).filter((v) => !blank(v)).join(" · ");
  const exact = groups(rowKey);
  add({ category: "duplicates", severity: "warning", title: "Exact duplicate rows", choose: "rows",
    explanation: "These rows are identical in every column. The first of each group is kept by default; a genuine repeat transaction should not be removed.",
    cells: exact.flatMap((g, gi) => g.map((r, k) => ({ row: r.n, value: preview(r), group: gi + 1, remove: k > 0 }))),
    fix: { kind: "removeRows", label: "Remove selected duplicate rows", sheet: s.name, rows: exact.flatMap((g) => g.slice(1).map((r) => r.n)) } }, "exact-dup");

  for (const role of ["id", "invoice"] as const) {
    const idx = first(role);
    if (idx === undefined) continue;
    const conflicting = groups((r) => (blank(r.cells[idx]) ? null : key(r.cells[idx]))).filter((g) => new Set(g.map(rowKey)).size > 1);
    const differs = (g: typeof rows) => live.filter((c) => c.idx !== idx && new Set(g.map((r) => r.cells[c.idx])).size > 1).map((c) => name(c.idx));
    add({
      category: "duplicates", choose: "rows",
      // Repeated invoice numbers are normal on line-item sheets; repeated transaction IDs are not.
      severity: role === "id" ? "error" : "warning",
      title: role === "id" ? `Duplicate IDs with conflicting values in "${name(idx)}"` : `Repeated invoice numbers in "${name(idx)}"`,
      explanation: role === "id"
        ? "The same ID appears on rows whose other values differ. IDs are normally unique, so one of these rows may be wrong or a duplicate."
        : "The same invoice number appears on more than one row. That's expected when each row is a line item; otherwise one may be a duplicate.",
      column: name(idx),
      cells: conflicting.flatMap((g, gi) => g.map((r) => ({ row: r.n, col: idx, value: r.cells[idx], group: gi + 1, note: `Differs in: ${differs(g).join(", ")}` }))),
      fix: { kind: "removeRows", label: "Remove selected rows", sheet: s.name, rows: [] },
    }, `dup-${role}`, idx);
  }

  const [p, d, a] = [first("party"), first("date"), first("amount")];
  if (p !== undefined && d !== undefined && a !== undefined) {
    const order = dateOrder(values(d));
    const combo = groups((r) => {
      const amt = readAmount(r.cells[a] ?? "");
      if (blank(r.cells[p]) || blank(r.cells[d]) || !amt) return null;
      const day = toIsoDate(r.cells[d], order);
      return `${key(r.cells[p])}|${day && day !== "invalid" ? day : key(r.cells[d])}|${amt.value.toFixed(2)}`;
    }).filter((g) => new Set(g.map(rowKey)).size > 1); // identical rows are already reported above
    add({ category: "duplicates", severity: "warning", choose: "rows",
      title: "Possible duplicates: same name, date and amount",
      explanation: `These rows share "${name(p)}", "${name(d)}" and "${name(a)}" but differ elsewhere. They may be the same transaction entered twice, or two genuine ones. Nothing is removed unless you select it.`,
      cells: combo.flatMap((g, gi) => g.map((r) => ({ row: r.n, value: preview(r), group: gi + 1, remove: false }))),
      fix: { kind: "removeRows", label: "Remove selected rows", sheet: s.name, rows: [] } }, "combo-dup");
  }

  // ── Per-column checks ──────────────────────────────────────
  const wsCells: Affected[] = [];
  for (const c of live) {
    const idx = c.idx, role = roles.get(idx) ?? null, col = name(idx), vals = values(idx);
    const empty = rows.filter((r) => blank(r.cells[idx]));
    const pct = Math.round(share(empty.length, rows.length) * 100);
    if (empty.length) {
      const important = role !== null;
      add({ category: "missing", severity: important ? "warning" : "info", choose: "cells", column: col,
        title: important ? `Missing ${ROLE_LABEL[role!]}s in "${col}"` : `Empty cells in "${col}"`,
        explanation: (important ? `Rows without a ${ROLE_LABEL[role!]} are hard to match or import. ` : "These cells are empty. That may be fine for optional fields. ")
          + (pct >= 50 ? `${pct}% of this column is empty.` : "You can type a value for each one."),
        cells: empty.map((r) => ({ row: r.n, col: idx, value: "" })) }, "missing", idx);
    }

    for (const r of rows) {
      const v = r.cells[idx] ?? "";
      if (!blank(v) && (v !== v.trim() || /\s{2,}/.test(v))) wsCells.push({ row: r.n, col: idx, value: v, suggestion: v.trim().replace(/\s+/g, " ") });
    }

    if (role === "date") {
      const order = dateOrder(vals);
      const bad: Affected[] = [], ambiguous: Affected[] = [], convert: Affected[] = [];
      const patterns = new Set<string>();
      for (const r of rows) {
        const v = r.cells[idx] ?? "";
        if (blank(v)) continue;
        const read = readDate(v), iso = toIsoDate(v, order);
        if (!read) bad.push({ row: r.n, col: idx, value: v, note: "Not a recognisable date" });
        else if (iso === "invalid") bad.push({ row: r.n, col: idx, value: v, note: "This date doesn't exist" });
        else if (iso === null) ambiguous.push({ row: r.n, col: idx, value: v });
        else { patterns.add(read.pattern); if (iso !== v.trim()) convert.push({ row: r.n, col: idx, value: v, suggestion: iso }); }
      }
      add({ category: "invalid", severity: "error", title: `Invalid dates in "${col}"`, choose: "cells", column: col,
        explanation: "These values can't be read as real calendar dates. Type the correct date (YYYY-MM-DD).", cells: bad }, "bad-date", idx);
      add({ category: "format", severity: "warning", title: `Ambiguous dates in "${col}"`, choose: "cells", column: col,
        explanation: "Day and month could be either way round (03/04 is 3 April or March 4), and no other date in this column settles it. Type the correct date; they are not converted automatically.", cells: ambiguous }, "ambiguous-date", idx);
      add({ category: "format", severity: "info", column: col,
        title: patterns.size > 1 ? `Mixed date formats in "${col}"` : `Dates not in YYYY-MM-DD in "${col}"`,
        explanation: (patterns.size > 1 ? `This column uses ${patterns.size} different date layouts. ` : "")
          + (order ? `Day/month order was read as ${order === "dmy" ? "day first" : "month first"} because some dates only make sense that way. ` : "")
          + "Converting to YYYY-MM-DD makes them sort and import reliably.",
        cells: convert, fix: { kind: "setCells", label: "Convert to YYYY-MM-DD", sheet: s.name, cells: convert.map((x) => ({ row: x.row!, col: idx, from: x.value, to: x.suggestion! })) } }, "date-format", idx);
    }

    if (role === "amount") {
      const bad: Affected[] = [], restyle: Affected[] = [], negatives: Affected[] = [], zeros: Affected[] = [];
      const styles = new Set<string>();
      let parsed = 0;
      for (const r of rows) {
        const v = r.cells[idx] ?? "";
        if (blank(v)) continue;
        const amt = readAmount(v);
        if (!amt) { bad.push({ row: r.n, col: idx, value: v, note: "Not a number" }); continue; }
        parsed++;
        styles.add(amt.style);
        if (amt.style !== "plain") restyle.push({ row: r.n, col: idx, value: v, suggestion: plainAmount(amt.value) });
        if (amt.value < 0) negatives.push({ row: r.n, col: idx, value: v });
        if (amt.value === 0) zeros.push({ row: r.n, col: idx, value: v });
      }
      add({ category: "invalid", severity: "error", title: `Non-numeric values in "${col}"`, choose: "cells", column: col,
        explanation: "This is an amount column, but these values aren't numbers. Totals and imports will skip or reject them.", cells: bad }, "bad-amount", idx);
      add({ category: "format", severity: "info", column: col,
        title: styles.size > 1 ? `Numbers formatted inconsistently in "${col}"` : `Numbers stored with symbols in "${col}"`,
        explanation: "Currency symbols, thousands separators and brackets are stored as text in many tools. Converting gives plain numbers (negative amounts keep their minus sign).",
        cells: restyle, fix: { kind: "setCells", label: "Convert to plain numbers", sheet: s.name, cells: restyle.map((x) => ({ row: x.row!, col: idx, from: x.value, to: x.suggestion! })) } }, "amount-format", idx);
      // Refunds, credits and adjustments are legitimately negative: only rare negatives in an otherwise positive column are worth a look.
      if (negatives.length && share(negatives.length, parsed) < 0.1 && !/credit|refund|adjust|balance|net|change|diff/i.test(col))
        add({ category: "invalid", severity: "warning", title: `Unusual negative amounts in "${col}"`, column: col,
          explanation: "Almost every amount in this column is positive. These negatives may be refunds or credits, or a sign error. Nothing is changed.", cells: negatives }, "negative", idx);
      add({ category: "invalid", severity: "info", title: `Zero amounts in "${col}"`, column: col,
        explanation: "Zero-value rows are sometimes placeholders or voided entries. Check they belong in the file.", cells: zeros }, "zero", idx);
    }

    if (role === "email") {
      add({ category: "invalid", severity: "error", title: `Invalid email addresses in "${col}"`, choose: "cells", column: col,
        explanation: "These don't look like email addresses (name@domain.com).",
        cells: rows.filter((r) => !blank(r.cells[idx]) && !EMAIL.test(r.cells[idx].trim())).map((r) => ({ row: r.n, col: idx, value: r.cells[idx] })) }, "email", idx);
    }

    if (role === null || role === "party") {
      // Mostly-numbers or mostly-text columns: the minority type is likely a typo or shifted value.
      const filled = rows.filter((r) => !blank(r.cells[idx]));
      const numeric = filled.filter((r) => readAmount(r.cells[idx]) !== null);
      const text = filled.filter((r) => readAmount(r.cells[idx]) === null);
      const minority = role === "party" ? numeric : numeric.length >= text.length ? text : numeric;
      if (filled.length >= 5 && minority.length && share(minority.length, filled.length) <= 0.2)
        add({ category: "invalid", severity: "warning", title: `Unexpected ${minority === numeric ? "numbers" : "text"} in "${col}"`, choose: "cells", column: col,
          explanation: `Most values in this column are ${minority === numeric ? "text" : "numbers"}. These ones aren't, which can mean a typo or values in the wrong column.`,
          cells: minority.map((r) => ({ row: r.n, col: idx, value: r.cells[idx] })) }, "mixed-type", idx);

      // Same value written differently: "ACME Ltd", "Acme Ltd ", "acme ltd" → the most common spelling.
      const variants = new Map<string, Map<string, number>>();
      for (const r of filled) {
        const v = r.cells[idx].trim().replace(/\s+/g, " ");
        const m = variants.get(v.toLowerCase()) ?? new Map<string, number>();
        m.set(v, (m.get(v) ?? 0) + 1);
        variants.set(v.toLowerCase(), m);
      }
      const pick = new Map([...variants].filter(([, m]) => m.size > 1).map(([k, m]) => [k, [...m].sort((x, y) => y[1] - x[1])[0][0]]));
      const change = filled.filter((r) => { const v = r.cells[idx].trim().replace(/\s+/g, " "); const to = pick.get(v.toLowerCase()); return to !== undefined && to !== v; })
        .map((r) => ({ row: r.n, col: idx, value: r.cells[idx], suggestion: pick.get(r.cells[idx].trim().replace(/\s+/g, " ").toLowerCase())! }));
      add({ category: "format", severity: "info", title: `Same value written differently in "${col}"`, column: col,
        explanation: "These differ only in capitalisation or spacing from a more common spelling in the same column, so totals by name would split them. They can be changed to the most common spelling.",
        cells: change, fix: { kind: "setCells", label: "Use the most common spelling", sheet: s.name, cells: change.map((x) => ({ row: x.row, col: idx, from: x.value, to: x.suggestion })) } }, "case", idx);
    }
  }
  add({ category: "format", severity: "info", title: "Extra spaces", explanation: "Leading, trailing or double spaces make identical values look different to formulas and imports.",
    cells: wsCells, fix: { kind: "setCells", label: "Trim extra spaces", sheet: s.name, cells: wsCells.map((x) => ({ row: x.row!, col: x.col!, from: x.value, to: x.suggestion! })) } }, "whitespace");

  return out;
}

export const analyzeWorkbook = (wb: Workbook) => wb.sheets.flatMap(analyzeSheet);

/** Counts for the results dashboard: affected cells/rows, not findings. */
export function summarize(findings: Finding[]) {
  const by = (f: (x: Finding) => boolean) => findings.filter(f).reduce((n, x) => n + x.cells.length, 0);
  return {
    total: by(() => true),
    errors: by((f) => f.severity === "error"), warnings: by((f) => f.severity === "warning"), info: by((f) => f.severity === "info"),
    duplicateRows: findings.filter((f) => f.id.endsWith("|exact-dup|")).reduce((n, f) => n + f.cells.filter((c) => c.remove).length, 0),
    byCategory: Object.fromEntries((["duplicates", "missing", "format", "invalid", "structure"] as Category[]).map((c) => [c, by((f) => f.category === c)])) as Record<Category, number>,
  };
}

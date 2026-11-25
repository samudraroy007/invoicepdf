// Deterministic parsing of the values bookkeeping spreadsheets contain: dates and amounts.

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

export type DateOrder = "dmy" | "mdy";
/** A recognised date: its layout (for spotting mixed formats) and the parts, or null parts when day/month is ambiguous. */
export type DateRead = { pattern: string; y: number; a: number; b: number; named: boolean } | null;

const valid = (y: number, m: number, d: number) => {
  const t = new Date(Date.UTC(y, m - 1, d));
  return m >= 1 && m <= 12 && t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
};
const year = (s: string) => (s.length === 2 ? 2000 + Number(s) : Number(s));

/**
 * Reads the layout of a date-like value. For "03/04/2026" a = 3, b = 4: which is the day depends on the column
 * (see dateOrder). ISO and month-name dates are unambiguous (named = true, a = month, b = day).
 */
export function readDate(raw: string): DateRead {
  const v = raw.trim();
  let m = v.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?$/);
  if (m) return { pattern: "YYYY-MM-DD", y: +m[1], a: +m[2], b: +m[3], named: true };
  m = v.match(/^(\d{1,2})([-/.])(\d{1,2})\2(\d{4}|\d{2})$/);
  if (m) return { pattern: `NN${m[2]}NN${m[2]}${m[4].length === 4 ? "YYYY" : "YY"}`, y: year(m[4]), a: +m[1], b: +m[3], named: false };
  m = v.match(/^(\d{1,2})[ -]([A-Za-z]{3,9})\.?[ -,]*(\d{4}|\d{2})$/); // 14 Oct 2026, 14-Oct-26
  if (m && MONTHS.includes(m[2].slice(0, 3).toLowerCase())) return { pattern: "D Mon YYYY", y: year(m[3]), a: MONTHS.indexOf(m[2].slice(0, 3).toLowerCase()) + 1, b: +m[1], named: true };
  m = v.match(/^([A-Za-z]{3,9})\.? (\d{1,2}),? (\d{4})$/); // Oct 14, 2026
  if (m && MONTHS.includes(m[1].slice(0, 3).toLowerCase())) return { pattern: "Mon D, YYYY", y: +m[3], a: MONTHS.indexOf(m[1].slice(0, 3).toLowerCase()) + 1, b: +m[2], named: true };
  return null;
}

/** Day-first or month-first for a column, decided only by values that prove it (a part above 12). Null = can't tell. */
export function dateOrder(values: string[]): DateOrder | null {
  let dmy = false, mdy = false;
  for (const v of values) {
    const d = readDate(v);
    if (!d || d.named) continue;
    if (d.a > 12) dmy = true;
    if (d.b > 12) mdy = true;
  }
  return dmy === mdy ? null : dmy ? "dmy" : "mdy";
}

/** YYYY-MM-DD, "invalid" for impossible dates (31/02/2026), or null when not a date or the day/month order is unknown. */
export function toIsoDate(raw: string, order: DateOrder | null): string | "invalid" | null {
  const d = readDate(raw);
  if (!d) return null;
  let month: number, day: number;
  if (d.named) [month, day] = [d.a, d.b];
  else if (order === "dmy") [day, month] = [d.a, d.b];
  else if (order === "mdy") [month, day] = [d.a, d.b];
  else if (d.a === d.b) [month, day] = [d.a, d.b];
  else if (d.a > 12 || d.b > 12) [day, month] = d.a > 12 ? [d.a, d.b] : [d.b, d.a];
  else return null; // 03/04/2026 with nothing else to go on: don't guess
  return valid(d.y, month, day) ? `${d.y}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}` : "invalid";
}

export type AmountRead = { value: number; style: string } | null;

/**
 * Reads amounts as people type them: "$1,234.50", "1.234,50 €", "(120.00)", "-45", "USD 20", "12%"→null.
 * style describes the formatting (symbol, separators, brackets) so mixed styles in one column can be reported.
 */
export function readAmount(raw: string): AmountRead {
  let v = raw.trim();
  if (!v || /%$/.test(v)) return null;
  const tags: string[] = [];
  let neg = false;
  if (/^\(.*\)$/.test(v)) { neg = true; v = v.slice(1, -1).trim(); tags.push("brackets"); }
  const cur = v.match(/^([A-Z]{3}|[$€£₹¥])\s*|\s*([A-Z]{3}|[$€£₹¥])$/);
  if (cur) { v = v.replace(cur[0], "").trim(); tags.push("currency"); }
  if (/^[-−]/.test(v)) { neg = !neg; v = v.slice(1).trim(); }
  if (/-$/.test(v)) { neg = !neg; v = v.slice(0, -1).trim(); tags.push("trailing minus"); }
  if (!/^\d[\d,.' ]*$/.test(v) || /[.,]{2}/.test(v)) return null;
  const lastDot = v.lastIndexOf("."), lastComma = v.lastIndexOf(",");
  let num: string;
  if (lastComma > lastDot && /,\d{1,2}$/.test(v)) { num = v.replace(/[.' ]/g, "").replace(",", "."); tags.push("decimal comma"); }
  else { num = v.replace(/[,' ]/g, ""); if (/[,' ]/.test(v)) tags.push("thousands"); }
  if (!/^\d+(\.\d+)?$/.test(num)) return null;
  const value = Number(num) * (neg ? -1 : 1);
  return { value, style: tags.sort().join("+") || "plain" };
}

/** Plain machine-readable number, e.g. 1234.5 → "1234.50" (two decimals unless the value needs more). */
export const plainAmount = (n: number) => (Number.isInteger(n * 100) ? n.toFixed(2) : String(n));

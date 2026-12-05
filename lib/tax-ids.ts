// Offline checks for Indian GST and UK/EU VAT numbers. Format and check digits only: they can't tell whether a number is
// registered or active (that needs the GST portal or VIES).

const B36 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
/** GST state codes: 01–38, plus 97 (other territory) and 99 (centre jurisdiction). */
const STATE = (n: number) => (n >= 1 && n <= 38) || n === 97 || n === 99;
export const GSTIN_SHAPE = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

/** "27 AAPFU0939F1ZV" → "27AAPFU0939F1ZV": spaces, dots and dashes removed, upper case. */
export const normalizeTaxId = (s: string) => s.replace(/[\s.\-]/g, "").toUpperCase();

/** The 15th character of a GSTIN, from the first 14 (the GSTN's base-36 weighted checksum). */
export function gstinCheckChar(first14: string) {
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const v = B36.indexOf(first14[i]) * (i % 2 ? 2 : 1);
    sum += Math.floor(v / 36) + (v % 36);
  }
  return B36[(36 - (sum % 36)) % 36];
}

/** null when valid, else what is wrong. */
export function gstinProblem(raw: string): string | null {
  const g = normalizeTaxId(raw);
  if (g.length !== 15) return `GSTIN should be 15 characters, this has ${g.length}`;
  if (!GSTIN_SHAPE.test(g)) return "GSTIN doesn't follow the pattern: 2-digit state code, 10-character PAN, entity number, Z, check character";
  if (!STATE(Number(g.slice(0, 2)))) return `GSTIN starts with ${g.slice(0, 2)}, which is not a GST state code`;
  if (gstinCheckChar(g) !== g[14]) return "GSTIN check character doesn't match: a character was probably misread";
  return null;
}

/** VAT number patterns (VIES formats, without the country prefix). */
const VAT: Record<string, RegExp> = {
  AT: /^U\d{8}$/, BE: /^[01]\d{9}$/, BG: /^\d{9,10}$/, CY: /^\d{8}[A-Z]$/, CZ: /^\d{8,10}$/, DE: /^\d{9}$/, DK: /^\d{8}$/,
  EE: /^\d{9}$/, EL: /^\d{9}$/, ES: /^[A-Z0-9]\d{7}[A-Z0-9]$/, FI: /^\d{8}$/, FR: /^[A-HJ-NP-Z0-9]{2}\d{9}$/, HR: /^\d{11}$/,
  HU: /^\d{8}$/, IE: /^\d[A-Z0-9+*]\d{5}[A-Z]{1,2}$/, IT: /^\d{11}$/, LT: /^(\d{9}|\d{12})$/, LU: /^\d{8}$/, LV: /^\d{11}$/,
  MT: /^\d{8}$/, NL: /^\d{9}B\d{2}$/, PL: /^\d{10}$/, PT: /^\d{9}$/, RO: /^\d{2,10}$/, SE: /^\d{12}$/, SI: /^\d{8}$/, SK: /^\d{10}$/,
  GB: /^(\d{9}|\d{12}|GD[0-4]\d{2}|HA[5-9]\d{2})$/, XI: /^(\d{9}|\d{12})$/,
};

/** UK VAT check digits: weights 8..2 on the first 7 digits plus the last 2 must be divisible by 97 (or 97 after adding 55). */
function ukCheck(digits: string) {
  const total = [8, 7, 6, 5, 4, 3, 2].reduce((s, w, i) => s + w * Number(digits[i]), 0) + Number(digits.slice(7, 9));
  return total % 97 === 0 || (total + 55) % 97 === 0;
}

/** For a number with an EU/UK country prefix: null when it fits, else what is wrong. Other numbers: undefined (not checked). */
export function vatProblem(raw: string): string | null | undefined {
  const v = normalizeTaxId(raw);
  const cc = v.slice(0, 2), rest = v.slice(2);
  const pattern = VAT[cc === "GR" ? "EL" : cc];
  if (!pattern) return undefined;
  if (!pattern.test(rest)) return `${cc} VAT number doesn't follow that country's format`;
  if ((cc === "GB" || cc === "XI") && /^\d{9}/.test(rest) && !ukCheck(rest)) return "UK VAT number check digits don't match: a digit was probably misread";
  return null;
}

/** HSN (goods: 4, 6 or 8 digits) or SAC (services: 6 digits starting 99). */
export const hsnProblem = (raw: string): string | null =>
  /^(\d{4}|\d{6}|\d{8})$/.test(raw.replace(/\s/g, "")) ? null : "HSN/SAC codes are 4, 6 or 8 digits";

/** GST rates in use, including CGST/SGST halves and the cess-free compensation slabs. */
export const GST_RATES = [0, 0.1, 0.125, 0.25, 1, 1.5, 2.5, 3, 5, 6, 7.5, 9, 12, 14, 18, 20, 28, 40];

// Document-quality types and wording, shared by the server checks and the UI (no PDF library imports here).

export type QualityCode =
  | "low_resolution" | "low_contrast" | "blurry" | "skewed" | "sideways" // poor scan
  | "handwriting" // pen/ink annotations found
  | "text_only_mode" // scanned pages, but no AI extractor configured
  | "scanned" | "blank_pages" | "partial_check"; // notes

export type QualityWarning = {
  code: QualityCode;
  /** "warning" holds the file until the user continues; "note" is informational. */
  level: "warning" | "note";
  message: string;
  pages: number[];
};

export type Quality = {
  kind: "digital" | "scanned" | "mixed";
  scannedPages: number[];
  warnings: QualityWarning[];
  /** When the user chose "Continue anyway" on a held file. */
  acknowledgedAt: string | null;
};

const SCAN_CODES: QualityCode[] = ["low_resolution", "low_contrast", "blurry", "skewed", "sideways"];

export const POOR_SCAN_MESSAGE =
  "This PDF appears to contain low-quality scanned pages. Some invoice values may not be readable. InvoicePDF will attempt extraction, but you may need to verify the results manually.";
export const HANDWRITING_MESSAGE =
  "Handwritten values may not be extracted reliably. For better results, upload a printed or digitally generated invoice instead.";
export const VERIFY_REMINDER =
  "Please verify extracted values against the original invoice before using them for accounting, tax or financial reporting.";

export const blocking = (q: Quality | null | undefined) => (q?.warnings ?? []).filter((w) => w.level === "warning");
export const needsConfirmation = (q: Quality | null | undefined) => blocking(q).length > 0;

export const pageList = (pages: number[]) =>
  pages.length === 0 ? "" : `${pages.length === 1 ? "page" : "pages"} ${pages.length > 6 ? `${pages.slice(0, 6).join(", ")}…` : pages.join(", ")}`;

/** Headline plus specific reasons for a held file. */
export function holdSummary(q: Quality | null | undefined) {
  const ws = blocking(q);
  if (!ws.length) return null;
  const scan = ws.filter((w) => SCAN_CODES.includes(w.code));
  const title = ws.some((w) => w.code === "handwriting") ? HANDWRITING_MESSAGE : scan.length ? POOR_SCAN_MESSAGE : ws[0].message;
  return { title, reasons: ws.map((w) => `${w.message}${w.pages.length ? ` (${pageList(w.pages)})` : ""}`) };
}

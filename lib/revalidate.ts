// Duplicate and validation re-checks over one owner's documents. No extraction code: the Netlify dispatcher's
// retention sweep (lib/sweep.ts) uses this, and its bundle must stay free of the extractor.
import { blocking, pageList } from "./quality-messages.ts";
import type { Doc, Issue } from "./schema.ts";
import { validateInvoice } from "./validate.ts";

/** Scan or handwriting concerns the user continued past stay visible as review items. */
function qualityIssues(doc: Doc): Issue[] {
  return blocking(doc.quality).map((w) => ({
    field: "document", kind: "quality", severity: "warning", page: w.pages.length === 1 ? w.pages[0] : null,
    message: `${w.message}${w.pages.length > 1 ? ` (${pageList(w.pages)})` : ""}. Verify the values against the PDF.`,
  }));
}

export function revalidate(doc: Doc, all: Doc[]) {
  // Duplicates are looked for only among the same owner's documents.
  const others = all.filter((d) => d.id !== doc.id && d.userId === doc.userId && d.invoice).map((d) => ({ ...d.invoice!, fileName: d.fileName, id: d.id }));
  doc.issues = doc.invoice ? [...qualityIssues(doc), ...validateInvoice(doc.invoice, others)] : [];
}

/**
 * Re-checks every document against the others, so duplicate flags appear on both copies and disappear when one
 * is removed or changed. An unreviewed "ready" invoice that gains a flag goes back to "needs_review".
 * Only the given owner's documents are read or changed.
 */
export function revalidateAll(all: Doc[], userId: string) {
  const mine = all.filter((d) => d.userId === userId);
  for (const d of mine) if (d.invoice) recheck(d, mine);
}

/** One invoice's checks against the owner's others, and the status that follows from them. */
export function recheck(d: Doc, mine: Doc[]) {
  revalidate(d, mine);
  if (d.status === "needs_review" && !d.issues.length) d.status = "ready";
  else if (d.status === "ready" && d.issues.length && !d.review?.reviewedAt) d.status = "needs_review";
}


import fs from "node:fs";
import Anthropic from "@anthropic-ai/sdk";
import { mutate, pdfPath } from "./db.ts";
import { extractInvoice } from "./extract.ts";
import { blocking, pageList } from "./quality-messages.ts";
import type { Doc, Invoice, Issue } from "./schema.ts";
import { validateInvoice } from "./validate.ts";

const now = () => new Date().toISOString();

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

/** Nothing that identifies or values the invoice was read: don't present it as a successful extraction. */
export const nothingRead = (i: Invoice) =>
  i.total === null && i.subtotal === null && i.amountDue === null && !i.invoiceNumber && !i.lineItems.some((l) => l.lineTotal !== null);

/**
 * Re-checks every document against the others, so duplicate flags appear on both copies and disappear when one
 * is removed or changed. An unreviewed "ready" invoice that gains a flag goes back to "needs_review".
 * Only the given owner's documents are read or changed.
 */
export function revalidateAll(all: Doc[], userId: string) {
  const mine = all.filter((d) => d.userId === userId);
  for (const d of mine) {
    if (!d.invoice) continue;
    revalidate(d, mine);
    if (d.status === "needs_review" && !d.issues.length) d.status = "ready";
    else if (d.status === "ready" && d.issues.length && !d.review?.reviewedAt) d.status = "needs_review";
  }
}

export async function processDocument(id: string) {
  const claimed = mutate((db) => {
    const d = db.documents.find((x) => x.id === id);
    if (!d || d.status === "processing" || d.status === "on_hold") return false; // never twice at once; held files wait for the user
    Object.assign(d, { status: "processing", error: null, updatedAt: now() });
    return true;
  });
  if (!claimed) return;

  try {
    const { invoice, extractor } = await extractInvoice(fs.readFileSync(pdfPath(id)));
    mutate((db) => {
      const d = db.documents.find((x) => x.id === id);
      if (!d) return; // deleted while processing
      if (nothingRead(invoice)) {
        Object.assign(d, { status: "failed", extractor, invoice: null, issues: [], updatedAt: now(), error: "No invoice values could be read from this PDF. Check that it is an invoice, or upload a clearer copy." });
        return;
      }
      // New extraction replaces any corrected values, so the review starts over.
      Object.assign(d, { invoice, extractor, review: { reviewedAt: null, corrections: [] }, updatedAt: now() });
      d.status = "needs_review";
      revalidateAll(db.documents, d.userId); // also flags the earlier copy this one duplicates
    });
  } catch (e) {
    console.error(`[pipeline] doc ${id} failed:`, (e as Error).message); // message only, never document contents
    mutate((db) => {
      const d = db.documents.find((x) => x.id === id);
      if (d) Object.assign(d, { status: "failed", error: friendly(e as Error), updatedAt: now() });
    });
  }
}

function friendly(e: Error) {
  const s = (e as { status?: number }).status;
  if (s === 401) return "AI provider rejected the API key. Check the key in .env.local (or the host's environment).";
  if (s === 429) return "AI provider rate limit reached. Wait a minute, then Reprocess.";
  if (s && s >= 500) return "AI provider is temporarily unavailable. Reprocess in a few minutes.";
  if (e instanceof Anthropic.APIConnectionError) return "Couldn't reach the AI provider. Check the server's internet connection, then Reprocess.";
  if (e.name === "ZodError" || e.name === "SyntaxError") return "AI returned data in an unexpected shape. Reprocess to try again.";
  // File-system errors carry server paths: never show them to users.
  if ((e as NodeJS.ErrnoException).code || /[A-Za-z]:\\|\/(?:home|tmp|var|Users)\//.test(e.message)) return "The stored PDF couldn't be read. Delete this document and upload the file again.";
  return e.message || "Extraction failed. Reprocess to try again.";
}

/** Runs a batch with limited concurrency so big uploads don't hit rate limits. */
export async function processMany(ids: string[], concurrency = 3) {
  const queue = [...ids];
  await Promise.all(
    Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
      for (let id; (id = queue.shift()); ) await processDocument(id);
    }),
  );
}

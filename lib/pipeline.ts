import { extractInvoice, extractStatement } from "./extract.ts";
import { validateStatement } from "./statement.ts";
import { files } from "./files.ts";
import { RepoError, type RepoErrorCode } from "./repo/errors.ts";
import { repo, type Lease } from "./repo/index.ts";
import type { Invoice } from "./schema.ts";
import { recheck, revalidateAll } from "./revalidate.ts";
import { dupKey } from "./validate.ts";

export { revalidate, revalidateAll } from "./revalidate.ts";

const now = () => new Date().toISOString();

/**
 * What the server log may say about a failure. SyntaxError (JSON.parse quotes the model's reply) and ZodError (lists
 * the parsed values' paths and issues) can carry extracted invoice text, so only their name is logged.
 */
export function logSafe(e: unknown): string {
  if (!(e instanceof Error)) return "unknown error";
  if (e.name === "SyntaxError" || e.name === "ZodError") return e.name;
  const status = (e as { status?: number }).status;
  return status ? `${e.message} (status ${status})` : e.message;
}

/** Nothing that identifies or values the invoice was read: don't present it as a successful extraction. */
export const nothingRead = (i: Invoice) =>
  i.total === null && i.subtotal === null && i.amountDue === null && !i.invoiceNumber && !i.lineItems.some((l) => l.lineTotal !== null);

/**
 * The owner's documents whose checks a change to `id` (its invoice becoming `next`) can affect: it, every invoice with
 * its current or new supplier (a duplicate always has the same supplier key), and any that flag it. revalidateAll over
 * this set gives each of them the same result as over all documents, without loading every invoice in full.
 */
export async function dupScope(userId: string, id: string, next: Invoice | null): Promise<string[]> {
  const [heads, flagging] = await Promise.all([repo.listInvoiceSuppliers(userId), repo.listFlagging(userId, id)]);
  const keyOf = new Map(heads.map((h) => [h.id, dupKey(h.supplierName)]));
  const keys = new Set([id, ...flagging].flatMap((x) => (keyOf.has(x) ? [keyOf.get(x)!] : [])));
  if (next) keys.add(dupKey(next.supplierName));
  return [...new Set([id, ...flagging, ...heads.filter((h) => keys.has(keyOf.get(h.id)!)).map((h) => h.id)])];
}

/** Re-runs a repository write that lost a version race (e.g. to a sibling's duplicate flag); `f` re-decides on fresh data. */
async function onConflict<T>(f: () => Promise<T>, attempts = 4, signal?: AbortSignal): Promise<T> {
  for (let n = 1; ; n++) {
    signal?.throwIfAborted();
    try {
      return await f();
    } catch (e) {
      if (!(e instanceof RepoError && e.code === "conflict") || n >= attempts) throw e;
      await new Promise((r) => setTimeout(r, 200 * n));
    }
  }
}

// Fixed customer-facing text for PDF retrieval failures (never a Storage key, path or provider message).
const PDF_ERRORS: Partial<Record<RepoErrorCode, string>> = {
  not_found: "The stored PDF is missing. Delete this document and upload the file again.",
  unavailable: "File storage is temporarily unavailable. Reprocess in a few minutes.",
  config: "File storage is not configured correctly. Contact support.",
};

/** The PDF from the DATA_STORE backend (local folder or Supabase Storage); no fallback between them. */
async function readPdf(userId: string, id: string) {
  try {
    return await files.get(userId, id);
  } catch (e) {
    const message = e instanceof RepoError && PDF_ERRORS[e.code];
    throw message ? new Error(message, { cause: e }) : e; // other errors keep the existing friendly() handling; cause: for the worker's retry decision
  }
}

export async function processDocument(userId: string, id: string) {
  let claimed: boolean;
  try {
    claimed = await onConflict(() => repo.updateDocumentsIn(userId, [id], (docs) => {
      const d = docs.find((x) => x.id === id);
      if (!d || d.status === "processing" || d.status === "on_hold") return false; // never twice at once; held files wait for the user
      Object.assign(d, { status: "processing", error: null, updatedAt: now() });
      return true;
    }));
  } catch (e) {
    // Not claimed, so nothing was extracted: don't leave it "queued" until the stale sweep, and don't throw out of
    // processMany (that would drop this worker's remaining files). Best effort: the same conflict may hit this too.
    console.error(`[pipeline] doc ${id} could not be started: ${logSafe(e)}`);
    await repo.updateDocumentsIn(userId, [id], (docs) => {
      const d = docs.find((x) => x.id === id);
      if (d?.status === "queued") Object.assign(d, { status: "failed", error: "Processing couldn't start. Click Reprocess to try again.", updatedAt: now() });
    }).catch(() => {});
    return;
  }
  if (!claimed) return;

  try {
    await extractAndSave(userId, id);
  } catch (e) {
    // Extraction failed, or its result could not be saved.
    console.error(`[pipeline] doc ${id} failed: ${logSafe(e)}`); // never document contents
    await repo.updateDocumentsIn(userId, [id], (docs) => {
      const d = docs.find((x) => x.id === id);
      if (d) Object.assign(d, { status: "failed", error: friendly(e as Error), updatedAt: now() });
    });
  }
}

/**
 * Extracts one already-claimed document and saves the result; throws when extraction or the save fails (the caller
 * records the failure). With a job lease (the durable worker), the save happens only while the lease holds and
 * completes the job in the same transaction; a lost lease throws RepoError "lease_lost" and saves nothing.
 * Once `signal` aborts (the worker lost its lease), no further step starts and its reason is thrown.
 */
export async function extractAndSave(userId: string, id: string, lease?: Lease, signal?: AbortSignal): Promise<"extracted" | "empty" | "gone"> {
  const pdf = await readPdf(userId, id);
  signal?.throwIfAborted();
  const { invoice, extractor } = await extractInvoice(pdf, signal);
  signal?.throwIfAborted();
  // Only this document changes here, so its own result is saved in one piece (never part of a multi-document batch).
  // A conflict with an unrelated sibling's update is retried here: the paid-for result is not thrown away as "failed".
  // Only the documents its duplicate checks can involve are read, never the owner's whole history. This scope is
  // taken before the save and can miss concurrent changes; the second step below re-takes it.
  const scope = await dupScope(userId, id, nothingRead(invoice) ? null : invoice);
  const saved = await onConflict(() => repo.updateDocumentsIn(userId, scope, (docs) => {
    const d = docs.find((x) => x.id === id);
    if (!d) return "gone"; // deleted while processing
    if (nothingRead(invoice)) {
      // No invoice left to have reviewed or corrected: stale corrections would wrongly block and warn on Reprocess.
      Object.assign(d, { status: "failed", extractor, invoice: null, issues: [], review: undefined, updatedAt: now(), error: "No invoice values could be read from this PDF. Check that it is an invoice, or upload a clearer copy." });
      return "empty";
    }
    // New extraction replaces any corrected values, so the review starts over.
    Object.assign(d, { invoice, extractor, review: { reviewedAt: null, corrections: [] }, updatedAt: now() });
    d.status = "needs_review";
    recheck(d, docs); // its own checks, including duplicates of the owner's other invoices
    return "extracted";
  }, lease), 4, signal);
  if (saved === "gone") return saved;
  // Separate step: flag (or clear) the copies this one duplicates, or that flagged it before an empty result.
  // The scope is recomputed after the save: one taken before it misses an identical invoice extracted concurrently
  // (each sees only itself). Whichever save lands last then sees the other in its fresh scope and flags both.
  // The extraction is already saved, so a failure here is logged and never marks it failed; the stale flags stay until
  // a later write whose duplicate scope includes them (an edit or extraction in the same supplier group, or a delete).
  try {
    const after = await dupScope(userId, id, saved === "extracted" ? invoice : null);
    await repo.updateDocumentsIn(userId, after, (docs) => revalidateAll(docs, userId));
  } catch (e) {
    console.error(`[pipeline] doc ${id} saved; duplicate re-check of other documents failed: ${logSafe(e)}`);
  }
  return saved;
}

/** The customer-facing text for a failure: fixed messages only, never provider text, paths or internals. */
export function friendly(e: Error) {
  const s = (e as { status?: number }).status;
  if (s === 401) return "Extraction is temporarily unavailable. Reprocess later, or contact support if this continues."; // a bad server key: the cause is in the server log
  if (s === 429) return "AI provider rate limit reached. Wait a minute, then Reprocess.";
  if (s && s >= 500) return "AI provider is temporarily unavailable. Reprocess in a few minutes.";
  if (s) return "Extraction failed. Reprocess to try again."; // any other provider status: its text is the provider's, not ours
  if (e.name === "ZodError" || e.name === "SyntaxError") return "AI returned data in an unexpected shape. Reprocess to try again.";
  // File-system errors carry server paths: never show them to users.
  if ((e as NodeJS.ErrnoException).code || /[A-Za-z]:\\|\/(?:home|tmp|var|Users)\//.test(e.message)) return "The stored PDF couldn't be read. Delete this document and upload the file again.";
  // Provider names and env vars stay in the server log above, never in customer-facing text.
  if (/gemini|openrouter|openai|anthropic|claude|_API_KEY/i.test(e.message)) return /scanned/i.test(e.message) ? "This PDF has no text layer (it looks scanned), and scanned invoices can't be read yet. Upload a digital PDF instead." : "Extraction failed. Reprocess to try again.";
  // Only our own plain Errors (fixed texts written for users) and RepoErrors are shown; a TypeError, a PDF parser error
  // or any library error may describe internals.
  if (Object.getPrototypeOf(e) !== Error.prototype && !(e instanceof RepoError)) return "Extraction failed. Reprocess to try again.";
  return e.message || "Extraction failed. Reprocess to try again.";
}

/** Runs a batch with limited concurrency so big uploads don't hit rate limits. */
export async function processMany(userId: string, ids: string[], concurrency = 3) {
  const queue = [...ids];
  await Promise.all(
    Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
      for (let id; (id = queue.shift()); ) await processDocument(userId, id);
    }),
  );
}

/**
 * Bank statements: extracts one claimed statement and saves it (with a lease, completing its job). Same contract as
 * extractAndSave; statements have no duplicate checks, so only this document is read and written.
 */
export async function extractStatementAndSave(userId: string, id: string, lease?: Lease, signal?: AbortSignal): Promise<"extracted" | "empty" | "gone"> {
  const pdf = await readPdf(userId, id);
  signal?.throwIfAborted();
  const { statement, extractor } = await extractStatement(pdf, signal);
  signal?.throwIfAborted();
  const saved = await repo.updateStatement(userId, id, (d) => {
    if (!statement.transactions.length && statement.openingBalance === null) {
      Object.assign(d, { status: "failed", extractor, statement: null, issues: [], updatedAt: now(), error: "No transactions could be read from this PDF. Check that it is a bank statement, or upload a clearer copy." });
      return "empty" as const;
    }
    Object.assign(d, { status: "needs_review", extractor, statement, issues: validateStatement(statement), error: null, updatedAt: now() });
    return "extracted" as const;
  }, lease);
  return saved ?? "gone";
}

/** Local store only (no job queue): runs statements in this process, recording failures on the document. */
export async function processStatements(userId: string, ids: string[]) {
  for (const id of ids) {
    const claimed = await repo.updateStatement(userId, id, (d) => {
      if (d.status === "processing") return false;
      Object.assign(d, { status: "processing", error: null, updatedAt: now() });
      return true;
    });
    if (!claimed) continue;
    try {
      await extractStatementAndSave(userId, id);
    } catch (e) {
      console.error(`[pipeline] statement ${id} failed: ${logSafe(e)}`);
      await repo.updateStatement(userId, id, (d) => void Object.assign(d, { status: "failed", error: friendly(e as Error), updatedAt: now() })).catch(() => {});
    }
  }
}

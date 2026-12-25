import type { Doc } from "./schema.ts";

/**
 * Optional abuse and usage limits from the environment. UNSET (or not a positive whole number) = not enforced: no plan
 * limit is approved yet, so none is built in. QUEUE_MAX_PER_USER caps a customer's queued + running extractions;
 * MONTHLY_PAGE_LIMIT caps pages (recorded usage + pending + the new document) per UTC month. Enforced in the database
 * (enqueue_extraction_job), so concurrent uploads can't pass together.
 * A value that is SET but invalid (zero, negative, decimal, text, or over 999,999,999) throws instead of silently turning
 * enforcement off: enqueueing then fails closed and the log names the variable, never its value. Blank counts as unset.
 */
export function quotaLimits(env: Record<string, string | undefined> = process.env): { maxQueued: number | null; maxPagesMonth: number | null } {
  const n = (name: string) => {
    const v = env[name]?.trim();
    if (!v) return null;
    if (!/^[1-9]\d{0,8}$/.test(v)) throw new Error(`Invalid configuration: ${name} must be a positive whole number (1 to 999999999) or unset.`);
    return Number(v);
  };
  return { maxQueued: n("QUEUE_MAX_PER_USER"), maxPagesMonth: n("MONTHLY_PAGE_LIMIT") };
}

/** The last six calendar months (UTC) as "YYYY-MM", oldest first. */
export const lastMonths = (now = new Date()) =>
  Array.from({ length: 6 }, (_, k) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 5 + k, 1)).toISOString().slice(0, 7));

/** Pages uploaded in the current calendar month (UTC). Failed documents still count: their pages were processed. */
export function pagesThisMonth(docs: Doc[], now = new Date()) {
  const month = now.toISOString().slice(0, 7); // "YYYY-MM"
  return docs.filter((d) => d.createdAt.startsWith(month)).reduce((sum, d) => sum + d.pages, 0);
}

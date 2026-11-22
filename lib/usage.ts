import type { Doc } from "./schema.ts";

/** Pages uploaded in the current calendar month (UTC). Failed documents still count: their pages were processed. */
export function pagesThisMonth(docs: Doc[], now = new Date()) {
  const month = now.toISOString().slice(0, 7); // "YYYY-MM"
  return docs.filter((d) => d.createdAt.startsWith(month)).reduce((sum, d) => sum + d.pages, 0);
}

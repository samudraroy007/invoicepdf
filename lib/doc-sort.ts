export type SortDir = "asc" | "desc";

/** The document list's sortable columns, and which way the first click sorts each. */
export const FIRST_DIR = {
  supplier: "asc", number: "asc", date: "desc", uploaded: "desc", deletes: "asc", status: "asc", issues: "desc", file: "asc", total: "desc",
} as const satisfies Record<string, SortDir>;
export type SortKey = keyof typeof FIRST_DIR;

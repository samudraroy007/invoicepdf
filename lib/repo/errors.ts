// Safe repository errors: a fixed category and a fixed message, so database text (messages, details, hints, SQL)
// and document contents can never reach a response or a log through them.

export type RepoErrorCode = "config" | "not_found" | "conflict" | "validation" | "unavailable" | "lease_lost" | "quota";

const MESSAGES: Record<RepoErrorCode, string> = {
  config: "Storage is not configured correctly.",
  not_found: "The record was not found.",
  conflict: "The record was changed or already exists. Reload and try again.",
  validation: "The data could not be saved because it is invalid.",
  unavailable: "Storage is temporarily unavailable. Try again shortly.",
  lease_lost: "This extraction job is no longer held by this worker.",
  quota: "A configured usage or queue limit was reached.",
};

export class RepoError extends Error {
  override name = "RepoError";
  readonly code: RepoErrorCode;
  readonly op: string;
  readonly sqlState?: string;
  /** `message` defaults to the category's fixed text; pass only constant strings (never values from data or the database). */
  constructor(code: RepoErrorCode, op: string, sqlState?: string, message: string = MESSAGES[code]) {
    super(message);
    this.code = code;
    this.op = op;
    this.sqlState = sqlState;
  }
  /** What logs and serialisation see: no stack, no cause. */
  toJSON() {
    return { name: this.name, code: this.code, op: this.op, sqlState: this.sqlState, message: this.message };
  }
}

/** enqueue_extraction_job's limit errors (custom SQLSTATEs). */
export const QUEUE_FULL = "QF001";
export const PAGE_LIMIT = "QP001";
export const DAILY_LIMIT = "QD001";
/** create_upload_intent: too many uploads pending for this customer. */
export const UPLOAD_LIMIT = "QU001";

const SQLSTATE = /^[0-9A-Z]{5}$/;

/** Wraps any thrown value. Only a SQLSTATE `code` is read from it; its message, details and hint are dropped. */
export function toRepoError(op: string, e: unknown): RepoError {
  if (e instanceof RepoError) return e;
  const raw = (e as { code?: unknown } | null)?.code;
  const state = typeof raw === "string" && SQLSTATE.test(raw) ? raw : undefined;
  return new RepoError(categorize(state), op, state);
}

function categorize(state?: string): RepoErrorCode {
  if (!state) return "unavailable";
  if (state === QUEUE_FULL || state === PAGE_LIMIT || state === DAILY_LIMIT || state === UPLOAD_LIMIT) return "quota";
  if (state === "23505" || state === "40001" || state === "40P01") return "conflict"; // unique, serialization, deadlock
  if (state.startsWith("23") || state.startsWith("22")) return "validation"; // integrity / data exceptions
  if (state === "42501" || state === "28000" || state === "28P01") return "config"; // permission / auth to the database
  return "unavailable";
}

/** One line with the operation, category and SQLSTATE only. Log at the layer that handles the error, once. */
export function logRepoError(err: RepoError) {
  console.error(`[repo] ${err.op} failed: ${err.code}${err.sqlState ? ` (sqlstate ${err.sqlState})` : ""}`);
}

/**
 * True only when a failed write is known not to have committed: the database rejected it with a SQLSTATE
 * (constraint, data, permission, serialization), or it was refused as invalid before being sent. Everything else
 * (network loss, timeout, no SQLSTATE, "unavailable", outcome-unknown errors) may still commit later.
 */
export function isDefinitive(err: RepoError): boolean {
  return err.code === "validation" || (!!err.sqlState && err.code !== "unavailable");
}

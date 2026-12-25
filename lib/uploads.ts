// Direct-to-Storage uploads (migration 20261201000000_direct_uploads.sql). Framework-neutral on purpose (no Next.js or
// server-only import): the scheduled dispatcher runs cleanup from here. It holds no credentials; callers pass the
// service-role client. The user id always comes from the verified session, never from a request.
import type { SupabaseClient } from "@supabase/supabase-js";
import { effectiveLimit, entitledSubscription, planPageLimit } from "./billing.ts";
import { logRepoError, RepoError, toRepoError } from "./repo/errors.ts";
import { pgUuid } from "./repo/mappers.ts";
import { quotaLimits } from "./usage.ts";

export const UPLOAD_BUCKET = "documents";
/** How long a customer has to finish and finalize an upload. The signed URL itself lives 2 hours (Supabase fixes that). */
export const INTENT_TTL_SECONDS = 30 * 60;
/** Cleanup waits this long past the signed URL's end, so nothing can still write to a path it deletes. */
export const CLEANUP_GRACE_SECONDS = 15 * 60;
const DEFAULT_MAX_PENDING = 100; // above MAX_FILES_PER_UPLOAD (50): one full batch plus a retry

/** UPLOAD_MAX_PENDING_PER_USER: pending uploads per customer. A value that is set but invalid throws (fails closed). */
export function maxPendingUploads(env: Record<string, string | undefined> = process.env): number {
  const v = env.UPLOAD_MAX_PENDING_PER_USER?.trim();
  if (!v) return DEFAULT_MAX_PENDING;
  if (!/^[1-9]\d{0,5}$/.test(v)) throw new Error("Invalid configuration: UPLOAD_MAX_PENDING_PER_USER must be a positive whole number (1 to 999999) or unset.");
  return Number(v);
}

export type Intent = { id: string; documentId: string; storagePath: string; expiresAt: string; reused: boolean; finalized: boolean };
export type IntentRow = { id: string; documentId: string; storagePath: string; fileName: string; declaredSize: number; sha256: string | null; state: string; expiresAt: string };
export type FinalizeOutcome = "created" | "already_finalized" | "not_found" | "expired" | "not_pending" | "size_mismatch" | "invalid";

type Res = { data: unknown; error: unknown };
async function rpc(client: SupabaseClient, op: string, args: Record<string, unknown>): Promise<unknown> {
  let r: Res;
  try {
    r = await client.rpc(op, args);
  } catch (e) {
    throw toRepoError(op, e);
  }
  if (r.error) throw toRepoError(op, r.error); // SQLSTATE only; database text is dropped
  return r.data;
}

function uuid(op: string, v: unknown) {
  try {
    return pgUuid(v);
  } catch {
    throw new RepoError("validation", op);
  }
}

const obj = (op: string, v: unknown) => {
  if (!v || typeof v !== "object") throw new RepoError("unavailable", op);
  return v as Record<string, unknown>;
};

const BYTES_PER_PAGE = 10 * 1024 * 1024; // above a phone photo or a dense scan
const FREE_STORAGE_BYTES = 50 * 1024 * 1024;
export const STORAGE_FULL = "You've uploaded as much as your plan allows this month. Delete files you don't need, or upgrade on the Plan and billing page.";

/**
 * True when `size` more bytes would take this customer over 10 MB per page of their monthly allowance, or over 50 MB
 * without a paid plan. Held files and
 * files over the page limit are stored without ever using a page, so pages alone don't bound storage.
 * Open on failure, like the request limits. shortcut: check-then-store, so a parallel burst can overshoot by what is in
 * flight; move it into the inserts if that is ever abused.
 */
export async function storageFull(client: SupabaseClient, userId: string, size: number): Promise<boolean> {
  try {
    const pages = effectiveLimit(await planPageLimit(() => client, userId), quotaLimits().maxPagesMonth);
    const cap = (await entitledSubscription(() => client, userId)) ? Infinity : FREE_STORAGE_BYTES;
    return Number(await rpc(client, "uploaded_bytes", { p_user_id: userId })) + size > Math.min(cap, pages * BYTES_PER_PAGE);
  } catch (e) {
    logRepoError(toRepoError("uploaded_bytes", e));
    return false;
  }
}

/**
 * Atomically checks the customer's limits and records the intent; the storage path is built by the database. sha256 is
 * the browser's claim about the bytes: it only decides which intent a retry reuses, finalize verifies it.
 */
export async function createIntent(client: SupabaseClient, userId: string, fileName: string, size: number, sha256: string, limits: { maxPages: number | null }): Promise<Intent> {
  const op = "create_upload_intent";
  const r = obj(op, await rpc(client, op, {
    p_user_id: uuid(op, userId), p_file_name: fileName, p_size: size, p_sha256: sha256, p_ttl_seconds: INTENT_TTL_SECONDS,
    p_max_pending: maxPendingUploads(), p_max_pages_month: limits.maxPages,
  }));
  return { id: uuid(op, r.id), documentId: uuid(op, r.document_id), storagePath: String(r.storage_path), expiresAt: String(r.expires_at), reused: r.reused === true, finalized: r.finalized === true };
}

/** The owner's intent, or null: someone else's and unknown ids look the same. */
export async function getIntent(client: SupabaseClient, userId: string, intentId: string): Promise<IntentRow | null> {
  const op = "get_upload_intent";
  let r: Res;
  try {
    r = await client.from("upload_intents").select("id, document_id, storage_path, file_name, declared_size, content_sha256, state, expires_at")
      .eq("user_id", uuid(op, userId)).eq("id", uuid(op, intentId)).limit(1);
  } catch (e) {
    throw toRepoError(op, e);
  }
  if (r.error) throw toRepoError(op, r.error);
  const row = (Array.isArray(r.data) ? r.data[0] : null) as Record<string, unknown> | null;
  if (!row) return null;
  return { id: String(row.id), documentId: String(row.document_id), storagePath: String(row.storage_path), fileName: String(row.file_name), declaredSize: Number(row.declared_size), sha256: typeof row.content_sha256 === "string" ? row.content_sha256 : null, state: String(row.state), expiresAt: String(row.expires_at) };
}

export type ClaimOutcome = "claimed" | "busy" | "already_finalized" | "not_found" | "expired" | "not_pending";

/** A 60 s lease so one request at a time inspects the PDF; "busy" means another request holds it. A crashed holder's lease expires. */
export async function claimFinalize(client: SupabaseClient, userId: string, intentId: string): Promise<ClaimOutcome> {
  const op = "claim_upload_finalize";
  return String(obj(op, await rpc(client, op, { p_user_id: uuid(op, userId), p_intent_id: uuid(op, intentId), p_lease_seconds: 60 })).outcome) as ClaimOutcome;
}

/** Gives the lease up after a transient failure (best effort: it expires on its own). */
export async function releaseFinalize(client: SupabaseClient, userId: string, intentId: string): Promise<void> {
  await rpc(client, "release_upload_finalize", { p_user_id: uuid("release_upload_finalize", userId), p_intent_id: uuid("release_upload_finalize", intentId) }).catch(() => undefined);
}

/** Validated by the caller (real size, pages and quality come from the downloaded object, never from the client). */
export async function finalizeIntent(client: SupabaseClient, userId: string, intentId: string, f: { size: number; pages: number; status: "queued" | "on_hold"; quality: unknown }) {
  const op = "finalize_upload_intent";
  const r = obj(op, await rpc(client, op, { p_user_id: uuid(op, userId), p_intent_id: uuid(op, intentId), p_size: f.size, p_pages: f.pages, p_status: f.status, p_quality: f.quality ?? null }));
  return { outcome: String(r.outcome) as FinalizeOutcome, documentId: typeof r.document_id === "string" ? r.document_id : null };
}

/** The intent can no longer be finalized (failed validation, or no URL could be issued). True when it changed. */
export async function rejectIntent(client: SupabaseClient, userId: string, intentId: string): Promise<boolean> {
  const op = "reject_upload_intent";
  return (await rpc(client, op, { p_user_id: uuid(op, userId), p_intent_id: uuid(op, intentId) })) === true;
}

const PATH = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.pdf$/;

/**
 * Deletes the objects of abandoned, rejected and expired intents (never a finalized one: the database only hands out
 * intents past their signed URL's life plus the grace, with no document on the path) and records it. Safe to repeat and
 * to overlap; a failed delete leaves the intent for the next run. Returns how many objects were removed.
 */
export async function runUploadCleanup(client: SupabaseClient, limit = 50): Promise<number> {
  const op = "claim_upload_cleanup";
  const claimed = await rpc(client, op, { p_limit: limit, p_grace_seconds: CLEANUP_GRACE_SECONDS });
  const rows = (Array.isArray(claimed) ? claimed : []) as { id?: unknown; storage_path?: unknown }[];
  const done: string[] = [];
  for (const row of rows) {
    if (typeof row.id !== "string" || typeof row.storage_path !== "string" || !PATH.test(row.storage_path)) continue;
    try {
      const { error } = await client.storage.from(UPLOAD_BUCKET).remove([row.storage_path]); // removing a missing object succeeds
      if (!error) done.push(row.id);
    } catch {
      // left for the next run
    }
  }
  if (done.length) await rpc(client, "complete_upload_cleanup", { p_ids: done });
  return done.length;
}

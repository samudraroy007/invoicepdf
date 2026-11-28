// Extraction job queue. DATA_STORE=supabase: durable Postgres jobs (extraction_jobs + the RPCs in
// 20261128000000_durable_extraction_jobs.sql), run by lib/worker.ts. DATA_STORE=json (local development only): no
// queue; extraction runs in-process after the response via after(), which is NOT durable (a restart loses it and
// the 15-minute stale sweep marks the document for Reprocess). There is no fallback between the two.
import "server-only";
import { after } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { defaultStore } from "./env.ts";
import { logSafe, processMany } from "./pipeline.ts";
import { RepoError, toRepoError } from "./repo/errors.ts";
import { repo, type Lease } from "./repo/index.ts";
import { pgUuid } from "./repo/mappers.ts";
import { supabaseAdmin } from "./supabase/admin.ts";

/** A claimed job; userId and documentId come from the database row, never from a caller. */
export type Job = { id: string; userId: string; documentId: string; attempts: number; maxAttempts: number };
export type FailOutcome = "retrying" | "failed" | "lease_lost";

export interface JobQueue {
  /** The document's live job id, or null when the owner has no such queued document. Idempotent. */
  enqueue(userId: string, documentId: string): Promise<string | null>;
  /** Leases the next due invoice job (or recovers one whose lease expired); null when none is due. */
  claim(worker: string, leaseSeconds: number): Promise<Job | null>;
  /** Extends the lease; false once it is lost. */
  renew(lease: Lease, leaseSeconds: number): Promise<boolean>;
  /** Records a failure: retried later while attempts remain and `retry` is set, else failed for good. */
  fail(lease: Lease, f: { retry: boolean; delaySeconds: number; lastError: string; message: string }): Promise<FailOutcome>;
}

type Res = { data: unknown; error: unknown };
async function rpc(client: () => SupabaseClient, op: string, args: Record<string, unknown>): Promise<unknown> {
  let r: Res;
  try {
    r = await client().rpc(op, args);
  } catch (e) {
    throw toRepoError(op, e);
  }
  if (r.error) throw toRepoError(op, r.error); // SQLSTATE only; database text is dropped
  return r.data;
}

function id(op: string, v: unknown) {
  try {
    return pgUuid(v);
  } catch {
    throw new RepoError("validation", op);
  }
}

/** The Postgres queue over a service-role client (tests pass a PGlite-backed one). */
export function createJobQueue(client: () => SupabaseClient): JobQueue {
  const lease = (l: Lease) => ({ p_job_id: l.jobId, p_worker: l.worker, p_attempt: l.attempt });
  return {
    async enqueue(userId, documentId) {
      const op = "enqueue_extraction_job";
      const r = await rpc(client, op, { p_user_id: id(op, userId), p_document_id: id(op, documentId) });
      return typeof r === "string" ? r : null;
    },
    async claim(worker, leaseSeconds) {
      const op = "claim_extraction_job";
      const data = await rpc(client, op, { p_worker: worker, p_kind: "invoice", p_lease_seconds: leaseSeconds });
      const row = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | null | undefined; // setof: PostgREST gives an array
      if (!row) return null;
      return { id: id(op, row.id), userId: id(op, row.user_id), documentId: id(op, row.document_id), attempts: Number(row.attempts), maxAttempts: Number(row.max_attempts) };
    },
    async renew(l, leaseSeconds) {
      return (await rpc(client, "renew_extraction_lease", { ...lease(l), p_lease_seconds: leaseSeconds })) === true;
    },
    async fail(l, f) {
      const r = await rpc(client, "fail_extraction_job", {
        ...lease(l), p_retry: f.retry, p_retry_delay_seconds: f.delaySeconds, p_last_error: f.lastError, p_document_error: f.message,
      });
      if (r === "retrying" || r === "failed" || r === "lease_lost") return r;
      throw new RepoError("unavailable", "fail_extraction_job");
    },
  };
}

/** The durable queue for DATA_STORE=supabase; null for the local JSON store. Mutable for tests only. */
export const jobs: { queue: JobQueue | null } = {
  queue: (process.env.DATA_STORE || defaultStore()) === "supabase" ? createJobQueue(supabaseAdmin) : null,
};

const START_FAILED = "Processing couldn't start. Click Reprocess to try again.";

/**
 * Starts extraction of the owner's just-queued documents without waiting for it. Returns the ids that could not be
 * queued; those are marked failed (best effort) so they never sit "queued" with nothing to run them.
 */
export async function startExtraction(userId: string, ids: string[]): Promise<string[]> {
  if (!ids.length) return [];
  const queue = jobs.queue;
  if (!queue) {
    after(() => processMany(userId, ids)); // local JSON store only: in-process, not durable
    return [];
  }
  const failed: string[] = [];
  for (const docId of ids) {
    try {
      const jobId = await queue.enqueue(userId, docId);
      if (jobId) console.info(`[jobs] ${JSON.stringify({ event: "enqueued", jobId, documentId: docId })}`);
      else failed.push(docId); // deleted or changed meanwhile
    } catch (e) {
      // An enqueue whose reply was lost may still have committed: the document stays queued for its job, and
      // marking it failed below then only removes it from the queue's view until Reprocess (the claim cancels it).
      console.error(`[jobs] ${JSON.stringify({ event: "enqueue_failed", documentId: docId, error: logSafe(e) })}`);
      failed.push(docId);
    }
  }
  if (failed.length)
    await repo.updateDocumentsIn(userId, failed, (docs) => {
      for (const d of docs) if (failed.includes(d.id) && d.status === "queued") Object.assign(d, { status: "failed", error: START_FAILED, updatedAt: new Date().toISOString() });
    }).catch((e) => console.error(`[jobs] could not mark ${failed.length} unqueued document(s) failed: ${logSafe(e)}`));
  return failed;
}

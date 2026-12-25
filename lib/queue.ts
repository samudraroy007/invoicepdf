// The Postgres extraction job queue (extraction_jobs + the RPCs in 20261128000000_durable_extraction_jobs.sql).
// Framework-neutral on purpose: no Next.js or server-only import, so a standalone worker runtime can load it. It holds
// no credentials; the caller passes the (service-role) client.
import type { SupabaseClient } from "@supabase/supabase-js";
import { RepoError, toRepoError } from "./repo/errors.ts";
import type { Lease } from "./repo/index.ts";
import { pgUuid } from "./repo/mappers.ts";
import { effectiveLimit, planPageLimit } from "./billing.ts";
import { quotaLimits } from "./usage.ts";

/** A claimed job; userId and documentId come from the database row, never from a caller. */
export type Job = { id: string; userId: string; documentId: string; attempts: number; maxAttempts: number; kind: "invoice" | "bank_statement" };
export type FailOutcome = "retrying" | "failed" | "lease_lost";
export type RateLimitOutcome = FailOutcome | "rate_limited";

export interface JobQueue {
  /** The document's live job id, or null when the owner has no such queued document. Idempotent. */
  enqueue(userId: string, documentId: string): Promise<string | null>;
  /** Leases the next due job (or recovers one whose lease expired), invoices before bank statements; null when none is due. */
  claim(worker: string, leaseSeconds: number): Promise<Job | null>;
  /** Extends the lease; false once it is lost. */
  renew(lease: Lease, leaseSeconds: number): Promise<boolean>;
  /** Records a failure: retried later while attempts remain and `retry` is set, else failed for good. */
  fail(lease: Lease, f: { retry: boolean; delaySeconds: number; lastError: string; message: string }): Promise<FailOutcome>;
  /** The provider rate-limited us: requeue without using an attempt and pause all claims for `cooldownSeconds`. */
  rateLimit(lease: Lease, f: { cooldownSeconds: number; lastError: string; message: string }): Promise<RateLimitOutcome>;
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
      const { maxQueued, maxPagesMonth } = quotaLimits(); // null = no env cap
      const user = id(op, userId);
      // The plan's monthly pages (or the free allowance), counted per UTC calendar month by the database, race-free.
      // shortcut: calendar month, not the subscription's billing period; switch if limits must follow renewal dates.
      const pages = effectiveLimit(await planPageLimit(client, user), maxPagesMonth);
      const r = await rpc(client, op, { p_user_id: user, p_document_id: id(op, documentId), p_max_queued: maxQueued, p_max_pages_month: pages });
      return typeof r === "string" ? r : null;
    },
    async claim(worker, leaseSeconds) {
      const op = "claim_extraction_job";
      for (const kind of ["invoice", "bank_statement"] as const) {
        const data = await rpc(client, op, { p_worker: worker, p_kind: kind, p_lease_seconds: leaseSeconds });
        const row = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | null | undefined; // setof: PostgREST gives an array
        if (row) return { id: id(op, row.id), userId: id(op, row.user_id), documentId: id(op, row.document_id), attempts: Number(row.attempts), maxAttempts: Number(row.max_attempts), kind };
      }
      return null;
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
    async rateLimit(l, f) {
      const r = await rpc(client, "rate_limit_extraction_job", {
        ...lease(l), p_cooldown_seconds: f.cooldownSeconds, p_last_error: f.lastError, p_document_error: f.message,
      });
      if (r === "rate_limited" || r === "retrying" || r === "failed" || r === "lease_lost") return r;
      throw new RepoError("unavailable", "rate_limit_extraction_job");
    },
  };
}

/** Live leases and due jobs (either kind), each counted only up to `cap`: all a dispatcher needs to size its starts. */
export type QueueStats = { active: number; due: number };

/** claim_extraction_job's global cap on live leases. Mirrored here only to avoid starting runs that can't claim. */
export const MAX_ACTIVE_WORKERS = 10;

/**
 * A snapshot for deciding how many worker runs to start; never the authority (claim_extraction_job re-checks under its
 * lock). "Due" mirrors the claim: queued with run_after reached, or running with an expired lease (crash recovery).
 * Uses this process's clock against the database's; a small skew only shifts a start by one dispatch.
 */
export async function queueStats(client: () => SupabaseClient, cap = MAX_ACTIVE_WORKERS, now = new Date()): Promise<QueueStats> {
  const at = now.toISOString();
  const count = async (q: PromiseLike<Res>) => {
    let r: Res;
    try {
      r = await q;
    } catch (e) {
      throw toRepoError("queue_stats", e);
    }
    if (r.error) throw toRepoError("queue_stats", r.error);
    return Array.isArray(r.data) ? r.data.length : 0;
  };
  const jobs = () => client().from("extraction_jobs").select("id");
  const [active, queued, expired] = await Promise.all([
    count(jobs().eq("status", "running").gt("locked_until", at).limit(cap)), // every kind, as the claim's cap counts
    count(jobs().eq("status", "queued").lt("run_after", at).limit(cap)),
    count(jobs().eq("status", "running").lt("locked_until", at).limit(cap)),
  ]);
  return { active, due: Math.min(cap, queued + expired) };
}

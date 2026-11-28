// Durable extraction worker core. Hosting-neutral: any trusted runtime (an HTTP trigger, a background function, a
// long-running process) calls runWorker(queue, options) repeatedly; the Postgres queue is the source of truth.
//
// Timing (the code's upper limits in lib/extract.ts, not measurements; PDF parsing is extra). Gemini: 120 s per attempt.
//   No OpenRouter key (production default, OPENROUTER_ALLOW_CUSTOMER_DATA=false): up to 3 attempts on 429/5xx with
//     6 s + 18 s backoff = 384 s (~6.4 min), the longest one extraction can take.
//   OpenRouter key set (development, or production only with that flag): ONE Gemini attempt (120 s), then on an outage
//     OpenRouter, up to 2 x 90 s + 3 s = 183 s: 303 s in all. The fallback replaces Gemini's retries, it doesn't add to them.
//   LEASE_SECONDS 150   longer than one whole Gemini attempt, so even a heartbeat stalled for a full provider call
//                       doesn't expire the lease; 5 heartbeats fit in it.
//   HEARTBEAT_MS 30 s   renews while extraction runs; a crashed worker's job is reclaimable at most 150 s later.
//   MAX_JOB_MS 10 min   above the 384 s limit plus parsing. Past it the worker stops renewing, so a hung
//                       job's lease runs out and another worker takes it (that counts as an attempt).
//   Retries             only 429, 5xx and temporary storage/database errors; 60 s then 120 s; max_attempts (3,
//                       the table default) counts every claim, crash recoveries included.
import "server-only";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { Job, JobQueue } from "./jobs.ts";
import { extractAndSave, friendly, logSafe } from "./pipeline.ts";
import { RepoError } from "./repo/errors.ts";
import type { Lease } from "./repo/index.ts";

export const LEASE_SECONDS = 150;
export const HEARTBEAT_MS = 30_000;
export const MAX_JOB_MS = 10 * 60_000;
const RETRY_BASE_SECONDS = 60;

export type WorkerOptions = {
  /** Stop claiming new jobs once aborted (the current job runs on; its lease protects it). */
  signal?: AbortSignal;
  /** Most jobs this run takes, one at a time. Default 1. */
  maxJobs?: number;
  /** This run's total time budget; no job is claimed that might not finish inside it. Default MAX_JOB_MS. */
  budgetMs?: number;
  leaseSeconds?: number;
  heartbeatMs?: number;
  maxJobMs?: number;
  /** Monotonic millisecond clock for the budget; tests inject a fake one. Default performance.now. */
  now?: () => number;
};
export type JobOutcome = "completed" | "retrying" | "failed" | "lease_lost" | "unrecorded";

/** Worth another attempt later: rate limits, provider outages, temporary storage/database failures. Never timeouts. */
export function retryable(e: unknown): boolean {
  const repoError = e instanceof RepoError ? e : (e as Error | null)?.cause instanceof RepoError ? (e as Error).cause as RepoError : null;
  if (repoError) return repoError.code === "unavailable" || repoError.code === "conflict";
  const status = (e as { status?: unknown } | null)?.status;
  return typeof status === "number" && (status === 429 || (status >= 500 && status <= 599));
}

export const retryDelaySeconds = (attempt: number) => RETRY_BASE_SECONDS * 2 ** Math.max(0, attempt - 1);

const log = (event: string, f: Record<string, unknown>) => console.info(`[worker] ${JSON.stringify({ event, ...f })}`);

/** Claims and runs jobs until none is due, maxJobs is reached, the budget is too short or `signal` aborts. */
export async function runWorker(queue: JobQueue, o: WorkerOptions = {}) {
  const { maxJobs = 1, maxJobMs = MAX_JOB_MS, budgetMs = maxJobMs, leaseSeconds = LEASE_SECONDS, now = performance.now.bind(performance) } = o;
  const worker = `worker-${randomUUID()}`; // per run: two runs never share a lease token
  const start = now();
  const outcomes: JobOutcome[] = [];
  // Elapsed time is only measured once a job has run: before the first claim nothing has elapsed, so a budget of at
  // least maxJobMs always admits the first job (re-reading the clock there would let a millisecond veto it).
  const roomForAnotherJob = () => budgetMs - (outcomes.length ? now() - start : 0) >= maxJobMs;
  while (outcomes.length < maxJobs && !o.signal?.aborted && roomForAnotherJob()) {
    const job = await queue.claim(worker, leaseSeconds);
    if (!job) break;
    outcomes.push(await runJob(queue, job, worker, { ...o, leaseSeconds, maxJobMs }));
  }
  return { worker, claimed: outcomes.length, outcomes };
}

async function runJob(queue: JobQueue, job: Job, worker: string, o: WorkerOptions & { leaseSeconds: number; maxJobMs: number }): Promise<JobOutcome> {
  const lease: Lease = { jobId: job.id, worker, attempt: job.attempts, documentId: job.documentId };
  const ids = { jobId: job.id, documentId: job.documentId, attempt: job.attempts }; // ids only: never contents, URLs or keys
  const started = Date.now();
  log("claimed", ids);

  let lost = false;
  let renewing = false;
  // Lease lost: stop the extraction at its next step (no new provider call or fallback starts; one already sent may
  // still finish on the provider's side). The fenced save would reject the result anyway.
  const cancel = new AbortController();
  const beat = setInterval(async () => {
    if (lost || renewing) return;
    if (Date.now() - started > o.maxJobMs) {
      clearInterval(beat); // let the lease run out: a hung job is recovered elsewhere
      log("deadline_exceeded", ids);
      return;
    }
    renewing = true;
    try {
      if (!(await queue.renew(lease, o.leaseSeconds))) {
        lost = true;
        cancel.abort(new RepoError("lease_lost", "renew_extraction_lease"));
        log("lease_lost", ids);
      }
    } catch (e) {
      log("renew_failed", { ...ids, error: logSafe(e) }); // transient: the next beat tries again
    } finally {
      renewing = false;
    }
  }, o.heartbeatMs ?? HEARTBEAT_MS);
  beat.unref?.();

  try {
    const result = await extractAndSave(job.userId, job.documentId, lease, cancel.signal);
    log("completed", { ...ids, result, ms: Date.now() - started });
    return "completed";
  } catch (e) {
    if (lost || (e instanceof RepoError && e.code === "lease_lost")) {
      log("result_discarded", { ...ids, reason: "lease_lost" }); // a newer attempt owns the job now
      return "lease_lost";
    }
    const retry = retryable(e);
    try {
      const outcome = await queue.fail(lease, { retry, delaySeconds: retryDelaySeconds(job.attempts), lastError: logSafe(e), message: friendly(e as Error) });
      log(outcome === "retrying" ? "retry_scheduled" : outcome === "failed" ? "failed" : "result_discarded", { ...ids, error: logSafe(e), retry });
      return outcome;
    } catch (f) {
      // Not recorded: the lease runs out and the job is claimed again (counting an attempt).
      log("fail_unrecorded", { ...ids, error: logSafe(e), recordError: logSafe(f) });
      return "unrecorded";
    }
  } finally {
    clearInterval(beat);
  }
}

/** True only for "Bearer <EXTRACTION_WORKER_SECRET>"; constant-time, and false whenever the secret is unset or short. */
export function workerAuthorized(header: string | null, secret = process.env.EXTRACTION_WORKER_SECRET): boolean {
  if (!secret || secret.length < 32 || !header?.startsWith("Bearer ")) return false;
  const digest = (s: string) => createHash("sha256").update(s).digest(); // equal lengths for timingSafeEqual
  return timingSafeEqual(digest(header.slice(7)), digest(secret));
}

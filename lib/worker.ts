// Durable extraction worker core. Hosting-neutral: any trusted runtime (an HTTP trigger, a background function, a
// long-running process) calls runWorker(queue, options) repeatedly; the Postgres queue is the source of truth.
// Outside Next.js, load this module (and bundle any standalone worker function) with the "react-server" export
// condition (`node --conditions=react-server`, esbuild `conditions: ["react-server"]`): that resolves "server-only" to
// its no-op build exactly as Next does for server code, while every client bundle still gets the throwing one.
// No Next.js module is in this file's import graph (tests/standalone-worker.test.ts).
//
// Timing (the code's upper limits in lib/extract.ts, not measurements; PDF parsing is extra). Gemini: 120 s per attempt.
//   No OpenRouter key (production default: free models are refused there): up to 3 attempts on 429/5xx with
//     6 s + 18 s backoff = 384 s (~6.4 min), the longest one extraction can take.
//   OpenRouter key set (development, or production with a paid model): ONE Gemini attempt (120 s), then on an outage
//     OpenRouter, up to 2 x 90 s + 3 s = 183 s: 303 s in all. The fallback replaces Gemini's retries, it doesn't add to them.
//   LEASE_SECONDS 150   longer than one whole Gemini attempt, so even a heartbeat stalled for a full provider call
//                       doesn't expire the lease; 5 heartbeats fit in it.
//   HEARTBEAT_MS 30 s   renews while extraction runs; a crashed worker's job is reclaimable at most 150 s later.
//   LEASE_SAFETY 20%    with no successful renewal for 120 s (80% of the lease, timed from when the claim or last
//                       renewal was sent) the worker cancels its own job, aborting any in-flight provider fetch,
//                       30 s before another worker could reclaim it. Three missed beats in a row are tolerated.
//   MAX_JOB_MS 10 min   above the 384 s limit plus parsing. Past it the worker stops renewing, so it cancels itself at
//                       that local deadline, then the lease runs out and another worker takes it (counts as an attempt).
//   Retries             only 429, 5xx and temporary storage/database errors; 60 s then 120 s; max_attempts (3,
//                       the table default) counts every claim, crash recoveries included.
import { alert } from "./alert.ts";
import "server-only";
import { randomUUID } from "node:crypto";
import type { Job, JobQueue } from "./queue.ts";
import { extractAndSave, extractStatementAndSave, friendly, logSafe } from "./pipeline.ts";
import { RepoError } from "./repo/errors.ts";
import type { Lease } from "./repo/index.ts";
import { notify } from "./webhooks.ts";

export const LEASE_SECONDS = 150;
export const HEARTBEAT_MS = 30_000;
export const MAX_JOB_MS = 10 * 60_000;
/** Share of the lease kept back: the worker cancels itself at 80% of it (120 s of 150) if no renewal succeeded. */
export const LEASE_SAFETY = 0.2;
const RETRY_BASE_SECONDS = 60;
/** Cooldown when the provider rate-limits us without saying when to retry. A pause length, not a provider quota. */
export const DEFAULT_COOLDOWN_SECONDS = 60;
const MAX_COOLDOWN_SECONDS = 3600;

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
export type JobOutcome = "completed" | "retrying" | "failed" | "lease_lost" | "unrecorded" | "rate_limited";

/** Worth another attempt later: rate limits, provider outages, temporary storage/database failures. Never timeouts. */
export function retryable(e: unknown): boolean {
  const repoError = e instanceof RepoError ? e : (e as Error | null)?.cause instanceof RepoError ? (e as Error).cause as RepoError : null;
  if (repoError) return repoError.code === "unavailable" || repoError.code === "conflict";
  const status = (e as { status?: unknown } | null)?.status;
  return typeof status === "number" && (status === 429 || (status >= 500 && status <= 599));
}

/** The AI provider answered 429 (a RepoError never carries a provider status). */
export const isRateLimit = (e: unknown) => !(e instanceof RepoError) && (e as { status?: unknown } | null)?.status === 429;
/** The provider's own Retry-After when it sent one (extract.ts), else the default; kept within what the database accepts. */
const cooldownFor = (e: unknown) => {
  const s = Math.ceil(Number((e as { retryAfterSeconds?: unknown }).retryAfterSeconds));
  return Number.isFinite(s) && s > 0 ? Math.min(s, MAX_COOLDOWN_SECONDS) : DEFAULT_COOLDOWN_SECONDS;
};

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
    const sent = performance.now(); // the database starts the lease after this, so a local deadline from here is early
    const job = await queue.claim(worker, leaseSeconds);
    if (!job) break;
    const outcome = await runJob(queue, job, worker, sent, { ...o, leaseSeconds, maxJobMs });
    outcomes.push(outcome);
    if (outcome === "completed" && job.kind !== "bank_statement") await notify(job.userId, "invoice.extracted", job.documentId); // after the job is saved; never throws
    if (outcome === "rate_limited") break; // claims are paused for everyone: don't keep asking, and never re-lease this job here
  }
  return { worker, claimed: outcomes.length, outcomes };
}

async function runJob(queue: JobQueue, job: Job, worker: string, claimSent: number, o: WorkerOptions & { leaseSeconds: number; maxJobMs: number }): Promise<JobOutcome> {
  const lease: Lease = { jobId: job.id, worker, attempt: job.attempts, documentId: job.documentId };
  const ids = { jobId: job.id, documentId: job.documentId, attempt: job.attempts }; // ids only: never contents, URLs or keys
  const started = Date.now();
  log("claimed", ids);

  let lost = false;
  let renewing = false;
  // Lease lost: stop the extraction at once. The in-flight provider fetch is aborted on our side and no new provider
  // call, retry or fallback starts (one already sent may still finish, and be billed, on the provider's side). The
  // fenced save would reject the result anyway.
  const cancel = new AbortController();
  const lose = (event: string, op: string) => {
    if (lost) return;
    lost = true;
    cancel.abort(new RepoError("lease_lost", op));
    log(event, ids);
  };
  // Local lease deadline: a renewal that keeps failing (database unreachable from here, a stalled heartbeat) or the
  // MAX_JOB_MS stop never reports "lost", so without this the worker would run on past its lease while another worker
  // reclaims the job: two provider calls for one job, and more than two in flight overall. It fires LEASE_SAFETY
  // before the earliest moment the database could let another claim in (measured from when the claim or renewal
  // was sent, on this process's monotonic clock).
  let expiry: ReturnType<typeof setTimeout> | undefined;
  const holdUntil = (sent: number) => {
    clearTimeout(expiry);
    expiry = setTimeout(() => lose("lease_expired", "local_lease_deadline"), sent + o.leaseSeconds * 1000 * (1 - LEASE_SAFETY) - performance.now());
    expiry.unref?.();
  };
  holdUntil(claimSent);
  const beat = setInterval(async () => {
    if (lost || renewing) return;
    if (Date.now() - started > o.maxJobMs) {
      clearInterval(beat); // stop renewing: the local deadline then cancels the job before its lease runs out
      log("deadline_exceeded", ids);
      return;
    }
    renewing = true;
    try {
      const sent = performance.now();
      if (!(await queue.renew(lease, o.leaseSeconds))) lose("lease_lost", "renew_extraction_lease");
      else if (!lost) holdUntil(sent);
    } catch (e) {
      log("renew_failed", { ...ids, error: logSafe(e) }); // transient: the next beat tries again
    } finally {
      renewing = false;
    }
  }, o.heartbeatMs ?? HEARTBEAT_MS);
  beat.unref?.();

  try {
    const result = await (job.kind === "bank_statement" ? extractStatementAndSave : extractAndSave)(job.userId, job.documentId, lease, cancel.signal);
    log("completed", { ...ids, result, ms: Date.now() - started });
    return "completed";
  } catch (e) {
    if (lost || (e instanceof RepoError && e.code === "lease_lost")) {
      log("result_discarded", { ...ids, reason: "lease_lost" }); // a newer attempt owns the job now
      return "lease_lost";
    }
    const retry = retryable(e);
    try {
      if (isRateLimit(e)) {
        const cooldownSeconds = cooldownFor(e);
        const outcome = await queue.rateLimit(lease, { cooldownSeconds, lastError: logSafe(e), message: friendly(e as Error) });
        log(outcome === "rate_limited" ? "rate_limited" : outcome === "lease_lost" ? "result_discarded" : "rate_limit_gave_up", { ...ids, cooldownSeconds, outcome });
        if (outcome === "failed") await alert("worker: AI rate limit, gave up on a file", e);
        return outcome;
      }
      const outcome = await queue.fail(lease, { retry, delaySeconds: retryDelaySeconds(job.attempts), lastError: logSafe(e), message: friendly(e as Error) });
      log(outcome === "retrying" ? "retry_scheduled" : outcome === "failed" ? "failed" : "result_discarded", { ...ids, error: logSafe(e), retry });
      // Our side or the provider's, not a bad file: a failed call (it has a status) or storage that stayed down.
      if (outcome === "failed" && (retry || typeof (e as { status?: unknown }).status === "number")) await alert("worker: a file failed", e);
      return outcome;
    } catch (f) {
      // Not recorded: the lease runs out and the job is claimed again (counting an attempt).
      log("fail_unrecorded", { ...ids, error: logSafe(e), recordError: logSafe(f) });
      return "unrecorded";
    }
  } finally {
    clearInterval(beat);
    clearTimeout(expiry);
  }
}

export { workerAuthorized } from "./dispatch.ts"; // moved there so the Netlify entry can check it before loading this module

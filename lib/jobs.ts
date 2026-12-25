// Extraction job queue. DATA_STORE=supabase: durable Postgres jobs (extraction_jobs + the RPCs in
// 20261128000000_durable_extraction_jobs.sql), run by lib/worker.ts. DATA_STORE=json (local development only): no
// queue; extraction runs in-process after the response via after(), which is NOT durable (a restart loses it and
// the 15-minute stale sweep marks the document for Reprocess). There is no fallback between the two.
import "server-only";
import { after } from "next/server";
import { MAX_ACTIVE_WORKERS, triggerWorkers } from "./dispatch.ts";
import { defaultStore } from "./env.ts";
import { logSafe, processMany, processStatements } from "./pipeline.ts";
import type { Doc } from "./schema.ts";
import { createJobQueue, type JobQueue } from "./queue.ts";
import { DAILY_LIMIT, PAGE_LIMIT, QUEUE_FULL, RepoError } from "./repo/errors.ts";
import { repo } from "./repo/index.ts";
import { supabaseAdmin } from "./supabase/admin.ts";

export { createJobQueue, type FailOutcome, type Job, type JobQueue } from "./queue.ts";

/** The durable queue for DATA_STORE=supabase (null for the local JSON store) and how workers are started. Mutable for tests only. */
export const jobs: { queue: JobQueue | null; trigger: (count: number) => Promise<number> } = {
  queue: (process.env.DATA_STORE || defaultStore()) === "supabase" ? createJobQueue(supabaseAdmin) : null,
  trigger: (count) => triggerWorkers(count),
};

const START_FAILED = "Processing couldn't start. Click Reprocess to try again.";
const LIMIT_MESSAGES: Record<string, string> = {
  [QUEUE_FULL]: "Too many documents are waiting to be processed. Wait for some to finish, then click Reprocess.",
  [PAGE_LIMIT]: "Your monthly page limit has been reached. Upgrade on the Plan and billing page, or click Reprocess once it resets next month.",
  [DAILY_LIMIT]: "Your files have been read too many times today. Click Reprocess tomorrow, or contact support if a file keeps failing.",
};

/**
 * Starts extraction of the owner's just-queued documents without waiting for it. Returns the ids that could not be
 * queued; those are marked failed (best effort) so they never sit "queued" with nothing to run them.
 */
export async function startExtraction(userId: string, ids: string[], kind: "invoice" | "bank_statement" = "invoice"): Promise<string[]> {
  if (!ids.length) return [];
  const queue = jobs.queue;
  if (!queue) {
    after(() => (kind === "invoice" ? processMany(userId, ids) : processStatements(userId, ids))); // local JSON store only: in-process, not durable
    return [];
  }
  const failed: string[] = [];
  const why = new Map<string, string>(); // a limit refusal says so; any other failure uses START_FAILED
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
      const limit = e instanceof RepoError && e.sqlState ? LIMIT_MESSAGES[e.sqlState] : undefined;
      if (limit) why.set(docId, limit);
    }
  }
  // Only after the database confirmed the jobs. At most MAX_ACTIVE_WORKERS starts however big the batch: each run chains to the next
  // job itself. Bounded (3 s) and never throws; a missed start is picked up by the scheduled dispatcher.
  const enqueued = ids.length - failed.length;
  if (enqueued) await jobs.trigger(Math.min(enqueued, MAX_ACTIVE_WORKERS)).catch(() => 0);
  const fail = (d: Doc) => {
    if (failed.includes(d.id) && d.status === "queued") Object.assign(d, { status: "failed", error: why.get(d.id) ?? START_FAILED, updatedAt: new Date().toISOString() });
  };
  if (failed.length)
    await (kind === "invoice" ? repo.updateDocumentsIn(userId, failed, (docs) => docs.forEach(fail)) : Promise.all(failed.map((id) => repo.updateStatement(userId, id, fail))))
      .catch((e) => console.error(`[jobs] could not mark ${failed.length} unqueued document(s) failed: ${logSafe(e)}`));
  return failed;
}

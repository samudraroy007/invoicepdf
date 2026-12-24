// Netlify Background Function body: runs durable extraction jobs with the existing worker core (lib/worker.ts) for at
// most one invocation, then starts one more run when due work remains. Deployed through
// netlify/functions/extraction-worker.mjs after scripts/build-functions.mjs bundles it. The platform answers the caller
// 202 at once, so the Response here only shows in tests and logs.
import { alert } from "../lib/alert.ts";
import { slots, triggerWorkers, workerAuthorized } from "../lib/dispatch.ts";
import { workerConfigProblems } from "../lib/env.ts";
import type { QueueStats } from "../lib/queue.ts";
import type { JobOutcome, WorkerOptions } from "../lib/worker.ts";

/** Netlify's background-function limit. */
export const INVOCATION_MS = 15 * 60_000;
/** Left unbudgeted at the end: cold start before the handler ran, the last job's final RPCs, the chain request. */
export const FINISH_MARGIN_MS = 60_000;

type Run = { claimed: number; outcomes: JobOutcome[] };
const log = (event: string, f: Record<string, unknown> = {}) => console.info(`[worker-fn] ${JSON.stringify({ event, ...f })}`);
const errorName = (e: unknown) => (e as { code?: string } | null)?.code ?? (e as Error | null)?.name ?? "Error"; // never the message

/** Swappable for tests. */
export const deps = {
  /** Imported only once the request is authorized and the configuration is valid, so a rejected call loads nothing. */
  async load(): Promise<{ run: (o: WorkerOptions) => Promise<Run>; stats: () => Promise<QueueStats> }> {
    const [{ runWorker }, { createJobQueue, queueStats }, { supabaseAdmin }] = await Promise.all([
      import("../lib/worker.ts"), import("../lib/queue.ts"), import("../lib/supabase/admin.ts"),
    ]);
    const queue = createJobQueue(supabaseAdmin);
    return { run: (o) => runWorker(queue, o), stats: () => queueStats(supabaseAdmin) };
  },
  trigger: (n: number) => triggerWorkers(n),
  now: () => performance.now(),
};

export default async function handler(req: Request): Promise<Response> {
  const t0 = deps.now();
  // Before anything else: no configuration read, module load or database call for an unauthorized caller.
  if (req.method !== "POST" || !workerAuthorized(req.headers.get("authorization"))) return new Response(null, { status: 401 });
  const problems = workerConfigProblems();
  if (problems.length) {
    log("config_invalid", { problems });
    await alert("worker: configuration incomplete");
    return new Response(null, { status: 500 });
  }

  let run: Run;
  let stats: () => Promise<QueueStats>;
  try {
    const w = await deps.load();
    stats = w.stats;
    // runWorker claims a job only while the remaining budget still fits a whole MAX_JOB_MS (10 min), so with 14 min
    // a second job starts only if the first took 4 min or less. maxJobs is left to that budget.
    run = await w.run({ maxJobs: Infinity, budgetMs: INVOCATION_MS - FINISH_MARGIN_MS - (deps.now() - t0) });
  } catch (e) {
    // A claim that failed: nothing was leased (or a held lease simply expires), and every finished job is already
    // recorded, so another run is always safe. Only a temporary database failure is thrown: Netlify retries a background
    // invocation that errors (1 min, then 2 min later). Anything else (a load or validation failure) would fail the
    // same way again, so it is returned and the scheduled dispatcher, not a retry, starts the next run.
    const code = (e as { code?: unknown } | null)?.code;
    const transient = code === "unavailable" || code === "conflict"; // as retryable() in lib/worker.ts
    log("run_failed", { error: errorName(e), retry: transient });
    if (transient) throw new Error(`worker run failed: ${errorName(e)}`); // no database text in the platform log
    await alert("worker: run failed", e);
    return new Response(null, { status: 500 });
  }
  log("run_finished", { claimed: run.claimed, outcomes: run.outcomes });

  // Self-chain: only after this run actually claimed work (so a chain always consumes a job or an attempt and can't
  // loop on its own), only when the queue still shows due work and a free slot, and only one run. Every outcome is
  // already recorded in the database, so a failed chain can't change any job: the scheduler covers it.
  let chained = 0;
  if (run.claimed > 0) {
    try {
      const n = slots(await stats(), 1);
      if (n) chained = await deps.trigger(n);
    } catch (e) {
      log("chain_failed", { error: errorName(e) });
    }
  }
  return Response.json({ claimed: run.claimed, outcomes: run.outcomes, chained });
}

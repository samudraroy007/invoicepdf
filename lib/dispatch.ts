// Starting extraction workers (the Netlify Background Function in netlify/worker.ts) and deciding how many to start.
// Framework-neutral: used by the Next.js upload path (lib/jobs.ts), the worker's self-chain and the scheduled
// dispatcher. Every start is only a hint: claim_extraction_job's cap and fair scheduling decide who runs what.
import "server-only";
import { createHash, timingSafeEqual } from "node:crypto";
import { isHttpsUrl } from "./env.ts";
import type { QueueStats } from "./queue.ts";

/** claim_extraction_job's global cap on live leases. Mirrored here only to avoid starting runs that can't claim. */
export const MAX_ACTIVE_WORKERS = 2;
/** The worker function's route (its config.path in netlify/functions/extraction-worker.mjs). */
export const WORKER_PATH = "/worker/extraction";
const TRIGGER_TIMEOUT_MS = 3_000;

/** True only for "Bearer <EXTRACTION_WORKER_SECRET>"; constant-time, and false whenever the secret is unset or short. */
export function workerAuthorized(header: string | null, secret = process.env.EXTRACTION_WORKER_SECRET): boolean {
  if (!secret || secret.length < 32 || !header?.startsWith("Bearer ")) return false;
  const digest = (s: string) => createHash("sha256").update(s).digest(); // equal lengths for timingSafeEqual
  return timingSafeEqual(digest(header.slice(7)), digest(secret));
}

/**
 * The worker's URL, built only from NEXT_PUBLIC_SITE_URL (validated deploy configuration), never from a request's Host
 * header or URL. Not Netlify's own URL variable: on a branch deploy that is the production site. Null when unusable.
 */
export function workerUrl(site = process.env.NEXT_PUBLIC_SITE_URL): string | null {
  return isHttpsUrl(site) ? new URL(WORKER_PATH, new URL(site!).origin).href : null;
}

/** How many runs to start: never more than the due work, the free lease slots or `cap`. */
export const slots = (s: QueueStats, cap = MAX_ACTIVE_WORKERS) => Math.max(0, Math.min(s.due, MAX_ACTIVE_WORKERS - s.active, cap));

type TriggerDeps = { url?: string | null; secret?: string; fetch?: typeof fetch; timeoutMs?: number };
const log = (event: string, f: Record<string, unknown>) => console.info(`[dispatch] ${JSON.stringify({ event, ...f })}`);

/**
 * Starts up to `count` worker runs; returns how many the platform accepted (202). Never throws: a missed start only
 * delays work, since the jobs are already durable and the scheduled dispatcher starts runs every five minutes.
 */
export async function triggerWorkers(count: number, d: TriggerDeps = {}): Promise<number> {
  if (count <= 0) return 0;
  const url = d.url === undefined ? workerUrl() : d.url;
  const secret = d.secret ?? process.env.EXTRACTION_WORKER_SECRET;
  if (!url || !secret || secret.length < 32) {
    log("trigger_skipped", { reason: "worker URL or secret not configured" });
    return 0;
  }
  const doFetch = d.fetch ?? fetch;
  const one = async (): Promise<number> => {
    try {
      // redirect "error": the secret is never re-sent to wherever a redirect points
      const res = await doFetch(url, { method: "POST", headers: { authorization: `Bearer ${secret}` }, redirect: "error", signal: AbortSignal.timeout(d.timeoutMs ?? TRIGGER_TIMEOUT_MS) });
      await res.body?.cancel();
      if (res.status === 202) return 1;
      log("trigger_failed", { status: res.status });
    } catch (e) {
      log("trigger_failed", { error: (e as Error)?.name ?? "Error" }); // no message: it could quote the URL
    }
    return 0;
  };
  const started = (await Promise.all(Array.from({ length: count }, one))).reduce((a, b) => a + b, 0);
  log("triggered", { requested: count, started });
  return started;
}

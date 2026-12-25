// Netlify Scheduled Function body (every 5 minutes, UTC): starts worker runs for due jobs the upload trigger or a
// self-chain missed (a failed trigger, a crashed run whose lease expired, a retry whose delay passed). A dispatcher
// only: it reads two small counts and makes at most MAX_ACTIVE_WORKERS HTTP requests; it never claims or extracts. It
// then runs small housekeeping: missed payments, abandoned uploads, retention. Deployed through
// netlify/functions/extraction-dispatch.mjs. Netlify gives scheduled functions no public URL in production.
import { alert } from "../lib/alert.ts";
import { slots, triggerWorkers } from "../lib/dispatch.ts";
import { workerConfigProblems } from "../lib/env.ts";
import type { QueueStats } from "../lib/queue.ts";

const log = (event: string, f: Record<string, unknown> = {}) => console.info(`[dispatch-fn] ${JSON.stringify({ event, ...f })}`);

/** Swappable for tests. */
export const deps = {
  async load(): Promise<{ stats: () => Promise<QueueStats> }> {
    const [{ queueStats }, { supabaseAdmin }] = await Promise.all([import("../lib/queue.ts"), import("../lib/supabase/admin.ts")]);
    return { stats: () => queueStats(supabaseAdmin) };
  },
  trigger: (n: number) => triggerWorkers(n),
  /** Applies payments whose webhook never arrived (lib/payment-recheck.ts). Off until the Razorpay keys are set. */
  async recheck(): Promise<number> {
    const [{ recheckPayments }, { razorpay, razorpayKeyId }, { supabaseAdmin }] = await Promise.all([import("../lib/payment-recheck.ts"), import("../lib/razorpay-api.ts"), import("../lib/supabase/admin.ts")]);
    return razorpayKeyId() ? recheckPayments(supabaseAdmin, razorpay) : 0;
  },
  /** Removes abandoned direct-upload objects (lib/uploads.ts). Best effort: a failure never affects dispatching. */
  async cleanup(): Promise<number> {
    const [{ runUploadCleanup }, { supabaseAdmin }] = await Promise.all([import("../lib/uploads.ts"), import("../lib/supabase/admin.ts")]);
    return runUploadCleanup(supabaseAdmin());
  },
  /** Retention: deletes documents past their expiry (lib/sweep.ts). Best effort, like cleanup. */
  async sweep(): Promise<number> {
    return (await import("../lib/sweep.ts")).sweepExpired();
  },
};

export default async function handler(): Promise<Response> {
  const problems = workerConfigProblems();
  if (problems.length) {
    log("config_invalid", { problems });
    await alert("dispatcher: configuration incomplete");
    return new Response(null, { status: 500 });
  }
  try {
    const s = await (await deps.load()).stats();
    // Free slots only: live leases count against the cap of 10. Overlapping or repeated dispatches can still start
    // extra runs; those find nothing to claim (claim_extraction_job enforces the cap under its lock) and exit.
    const n = slots(s);
    const started = n ? await deps.trigger(n) : 0;
    log("dispatched", { ...s, started });
    const paid = await deps.recheck().catch(async (e) => {
      log("recheck_failed", { error: (e as { code?: string } | null)?.code ?? (e as Error | null)?.name ?? "Error" });
      await alert("billing: payment re-check failed", e);
      return 0;
    });
    if (paid) log("payments_fixed", { fixed: paid });
    const cleaned = await deps.cleanup().catch((e) => (log("cleanup_failed", { error: (e as { code?: string } | null)?.code ?? (e as Error | null)?.name ?? "Error" }), 0));
    if (cleaned) log("upload_cleanup", { removed: cleaned });
    const expired = await deps.sweep().catch((e) => (log("retention_failed", { error: (e as { code?: string } | null)?.code ?? (e as Error | null)?.name ?? "Error" }), 0));
    if (expired) log("retention", { removed: expired });
    return Response.json({ ...s, started });
  } catch (e) {
    log("dispatch_failed", { error: (e as { code?: string } | null)?.code ?? (e as Error | null)?.name ?? "Error" });
    await alert("dispatcher: failed", e);
    return new Response(null, { status: 500 });
  }
}

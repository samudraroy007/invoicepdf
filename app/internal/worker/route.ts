import { NextResponse } from "next/server";
import { jobs } from "@/lib/jobs";
import { runWorker, workerAuthorized } from "@/lib/worker";

/**
 * Trusted trigger for the extraction worker: POST with "Authorization: Bearer <EXTRACTION_WORKER_SECRET>" (server-side
 * callers only: a scheduler or background runtime, never the browser). It takes no ids or users: jobs and their
 * owners come only from the queue. Outside /api, so the session proxy doesn't apply; the secret is the only gate.
 *
 * Runs at most one job inside this request. It is NOT a durable worker: if the platform ends the request early, the
 * job's lease expires and the next call recovers it. The caller must allow the request MAX_JOB_MS (10 min) to finish.
 */
export async function POST(req: Request) {
  if (!workerAuthorized(req.headers.get("authorization"))) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!jobs.queue) return NextResponse.json({ error: "No durable job queue on this storage backend." }, { status: 404 });
  const { claimed, outcomes } = await runWorker(jobs.queue, { signal: req.signal });
  return NextResponse.json({ claimed, outcomes });
}

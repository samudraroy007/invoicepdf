import { jobs } from "@/lib/jobs";
import { supabaseAdmin } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic"; // never a copy saved at build time

/** For the uptime monitor (20270102000000_uptime_monitor.sql): 200 when the site can read its database. Public, says nothing else. */
export async function GET() {
  try {
    if (jobs.queue) {
      const { error } = await supabaseAdmin().from("documents").select("id").limit(1).abortSignal(AbortSignal.timeout(10_000));
      if (error) throw error;
    }
    return Response.json({ ok: true });
  } catch (e) {
    console.error(`[health] database check failed: ${(e as { code?: string } | null)?.code ?? "no code"}`);
    return Response.json({ ok: false }, { status: 503 });
  }
}

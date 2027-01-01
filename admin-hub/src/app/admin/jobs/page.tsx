import Link from "next/link";
import { PageTitle } from "@/components/ui";
import { requireAdmin } from "@/lib/auth";
import { when } from "@/lib/format";
import { db, emailsFor, must } from "@/lib/supabase";

// Read-only: a failed document is reprocessed by the customer from their documents page.
export default async function Jobs() {
  await requireAdmin();
  const jobs = must(
    await db().from("extraction_jobs")
      .select("id, user_id, document_id, kind, attempts, max_attempts, last_error, model, cost_usd, updated_at")
      .eq("status", "failed").order("updated_at", { ascending: false }).limit(100),
  ) ?? [];
  const emails = await emailsFor(jobs.map((j) => j.user_id));
  return (
    <div>
      <PageTitle title="Failed jobs" sub="Newest 100 extraction jobs that used up their attempts. Errors never contain document contents." />
      <div className="card overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr><th className="th">When</th><th className="th">Customer</th><th className="th">Kind</th><th className="th">Attempts</th><th className="th">Error</th><th className="th">Cost</th></tr>
          </thead>
          <tbody>
            {jobs.map((j) => (
              <tr key={j.id} className="hover:bg-side">
                <td className="td whitespace-nowrap">{when(j.updated_at)}</td>
                <td className="td"><Link href={`/admin/customers/${j.user_id}`} className="hover:text-accent">{emails.get(j.user_id) ?? j.user_id}</Link></td>
                <td className="td">{j.kind.replace("_", " ")}</td>
                <td className="td tabular-nums">{j.attempts}/{j.max_attempts}</td>
                <td className="td text-red">{j.last_error ?? "-"}{j.model && <div className="text-xs text-muted">{j.model}</div>}</td>
                <td className="td tabular-nums">${Number(j.cost_usd).toFixed(4)}</td>
              </tr>
            ))}
            {jobs.length === 0 && <tr><td className="td text-muted" colSpan={6}>No failed jobs.</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}

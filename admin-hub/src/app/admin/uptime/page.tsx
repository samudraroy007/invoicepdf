import { Badge, PageTitle, Section } from "@/components/ui";
import { requireAdmin } from "@/lib/auth";
import { when } from "@/lib/format";
import { db, must } from "@/lib/supabase";

const STALE_MS = 15 * 60_000; // checks run every 5 minutes

const lasted = (from: string, to: string | null) => `${Math.max(1, Math.round((Date.parse(to ?? new Date().toISOString()) - Date.parse(from)) / 60_000))} min`;

// Read-only: the database itself checks the site and posts to Discord (migration 20270102000000_uptime_monitor.sql).
export default async function Uptime() {
  await requireAdmin();
  const [monitor, list] = await Promise.all([
    db().from("uptime_monitor").select("url, alerts_on, up, failing_since, checked_at, message").single(),
    db().from("uptime_outages").select("id, started_at, ended_at, reason").order("started_at", { ascending: false }).limit(50),
  ]);
  const m = must(monitor)!;
  const outages = must(list) ?? [];
  const stale = !!m.checked_at && new Date().getTime() - Date.parse(m.checked_at) > STALE_MS;
  const problem = !m.url ? "The monitor is off: no site address is set. See docs/admin-hub.md, step 6."
    : stale ? "The monitor has stopped checking. In Supabase, open Integrations, then Cron, and look at the job called uptime."
    : !m.alerts_on ? "Discord alerts are off: no webhook address is set. See docs/admin-hub.md, step 6."
    : m.message ? "The latest Discord message is not confirmed as delivered yet. It is sent again every minute."
    : null;
  return (
    <div>
      <PageTitle title="Uptime" sub="Checks the customer site every 5 minutes. Two failed checks in a row count as down and send a Discord message." />
      {problem && <p role="status" className="mb-4 rounded-lg bg-orange-soft px-3 py-2 text-sm text-orange">{problem}</p>}
      <div className="card mb-6 p-4">
        <Badge value={!m.url ? "off" : stale || m.up === null ? "unknown" : m.up ? "up" : "down"} />
        <div className="mt-2 text-sm break-all">{m.url ?? "-"}</div>
        <div className="mt-1 text-xs text-muted">Last check: {when(m.checked_at)}{m.failing_since && `. Failing since ${when(m.failing_since)}`}</div>
      </div>
      <Section title="Outages" sub="Newest 50.">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr><th className="th">Went down</th><th className="th">Back up</th><th className="th">Lasted</th><th className="th">Reason</th></tr>
            </thead>
            <tbody>
              {outages.map((o) => (
                <tr key={o.id} className="hover:bg-side">
                  <td className="td whitespace-nowrap">{when(o.started_at)}</td>
                  <td className="td whitespace-nowrap">{o.ended_at ? when(o.ended_at) : <Badge value="down" />}</td>
                  <td className="td tabular-nums whitespace-nowrap">{lasted(o.started_at, o.ended_at)}</td>
                  <td className="td">{o.reason}</td>
                </tr>
              ))}
              {outages.length === 0 && <tr><td className="td text-muted" colSpan={4}>No outages recorded.</td></tr>}
            </tbody>
          </table>
        </div>
      </Section>
    </div>
  );
}

import Link from "next/link";
import { PageTitle } from "@/components/ui";
import { requireAdmin } from "@/lib/auth";
import { day } from "@/lib/format";
import { db, must } from "@/lib/supabase";

type Stats = {
  users: number; users_today: number; documents_today: number; pages_this_month: number; ai_cost_this_month: number;
  jobs_waiting: number; jobs_failed_24h: number; live_plans: Record<string, number>;
};

type Week = { week: string; signups: number; first_uploads: number; first_exports: number; paid: number };

export default async function Dashboard() {
  const admin = await requireAdmin();
  const [stats, weekly] = await Promise.all([db().rpc("admin_stats"), db().rpc("admin_weekly")]);
  const s = must(stats) as Stats;
  const weeks = must(weekly) as Week[];
  const plans = Object.entries(s.live_plans);
  const cards = [
    { label: "Customers", value: s.users, sub: `${s.users_today} joined today` },
    { label: "Paying plans", value: plans.reduce((n, [, c]) => n + c, 0), sub: plans.map(([p, c]) => `${c} ${p}`).join(", ") || "none yet" },
    { label: "Pages this month", value: s.pages_this_month, sub: `${s.documents_today} documents uploaded today` },
    { label: "AI cost this month", value: `$${Number(s.ai_cost_this_month).toFixed(2)}`, sub: "all extraction attempts" },
    { label: "Jobs waiting", value: s.jobs_waiting, sub: "queued or running now" },
    { label: "Failed jobs (24h)", value: s.jobs_failed_24h, sub: <Link href="/admin/jobs" className="underline">see failed jobs</Link>, bad: s.jobs_failed_24h > 0 },
  ];
  return (
    <div>
      <PageTitle title="Dashboard" sub={<>Signed in as {admin.email} ({admin.role}). Days and months are UTC.</>} />
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
        {cards.map((c) => (
          <div key={c.label} className="card p-5">
            <div className={`text-3xl font-semibold tabular-nums ${c.bad ? "text-red" : ""}`}>{c.value.toLocaleString()}</div>
            <div className="text-sm font-medium mt-1">{c.label}</div>
            <div className="text-xs text-muted mt-0.5">{c.sub}</div>
          </div>
        ))}
      </div>
      <h2 className="mt-8 text-lg font-semibold">New customers per week</h2>
      <p className="mt-1 mb-3 text-sm text-muted">Each customer counts once per column, in the week of their first time. Weeks start on Monday. Deleted accounts and plans given by an admin are not counted.</p>
      <div className="card overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr><th className="th">Week of</th><th className="th">Signed up</th><th className="th">First upload</th><th className="th">First export</th><th className="th">Started paying</th></tr>
          </thead>
          <tbody className="tabular-nums">
            {weeks.map((w) => (
              <tr key={w.week}>
                <td className="td">{day(w.week)}</td><td className="td">{w.signups}</td><td className="td">{w.first_uploads}</td><td className="td">{w.first_exports}</td><td className="td">{w.paid}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

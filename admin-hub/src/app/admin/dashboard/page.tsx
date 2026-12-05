import Link from "next/link";
import { PageTitle } from "@/components/ui";
import { requireAdmin } from "@/lib/auth";
import { db, must } from "@/lib/supabase";

type Stats = {
  users: number; users_today: number; documents_today: number; pages_this_month: number; ai_cost_this_month: number;
  jobs_waiting: number; jobs_failed_24h: number; live_plans: Record<string, number>;
};

export default async function Dashboard() {
  const admin = await requireAdmin();
  const s = must(await db().rpc("admin_stats")) as Stats;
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
    </div>
  );
}

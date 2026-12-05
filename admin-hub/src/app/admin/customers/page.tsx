import Link from "next/link";
import { Badge, PageTitle } from "@/components/ui";
import { requireAdmin } from "@/lib/auth";
import { day, param } from "@/lib/format";
import { db, must } from "@/lib/supabase";

export type Customer = {
  user_id: string; email: string | null; full_name: string | null; created_at: string; plan: string | null; plan_status: string | null;
  cancel_at_period_end: boolean | null; pages_this_month: number; documents: number;
};

export default async function Customers(props: PageProps<"/admin/customers">) {
  await requireAdmin();
  const q = param((await props.searchParams).q).trim();
  const rows = must(await db().rpc("admin_list_customers", { p_search: q || null, p_limit: 100 })) as Customer[];
  return (
    <div>
      <PageTitle title="Customers" sub="Newest first, up to 100. Pages are this UTC month." />
      <form className="mb-4 flex gap-2">
        <input name="q" defaultValue={q} placeholder="Search email or name" aria-label="Search customers" className="input w-72" />
        <button className="btn">Search</button>
      </form>
      <div className="card overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr><th className="th">Customer</th><th className="th">Plan</th><th className="th">Pages</th><th className="th">Documents</th><th className="th">Joined</th></tr>
          </thead>
          <tbody>
            {rows.map((c) => (
              <tr key={c.user_id} className="hover:bg-side">
                <td className="td">
                  <Link href={`/admin/customers/${c.user_id}`} className="font-medium underline-offset-2 hover:underline">{c.email ?? c.user_id}</Link>
                  {c.full_name && <div className="text-xs text-muted">{c.full_name}</div>}
                </td>
                <td className="td">
                  {c.plan ? <>{c.plan} <Badge value={c.plan_status} />{c.cancel_at_period_end && <span className="text-xs text-muted"> cancelling</span>}</> : <span className="text-muted">free</span>}
                </td>
                <td className="td tabular-nums">{c.pages_this_month}</td>
                <td className="td tabular-nums">{c.documents}</td>
                <td className="td">{day(c.created_at)}</td>
              </tr>
            ))}
            {rows.length === 0 && <tr><td className="td text-muted" colSpan={5}>No customers found.</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}

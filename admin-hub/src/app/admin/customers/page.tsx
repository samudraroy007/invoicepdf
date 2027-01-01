import Link from "next/link";
import { Search } from "lucide-react";
import { unblockEmail } from "@/app/admin/actions";
import { ConfirmButton } from "@/components/ConfirmButton";
import { Back, Badge, Notice, PageTitle, Section } from "@/components/ui";
import { requireAdmin } from "@/lib/auth";
import { day, param } from "@/lib/format";
import { db, must } from "@/lib/supabase";

export type Customer = {
  user_id: string; email: string | null; full_name: string | null; created_at: string; plan: string | null; plan_status: string | null;
  cancel_at_period_end: boolean | null; pages_this_month: number; documents: number;
};

export default async function Customers(props: PageProps<"/admin/customers">) {
  await requireAdmin();
  const sp = await props.searchParams;
  const q = param(sp.q).trim();
  const [list, blockedRes] = await Promise.all([
    db().rpc("admin_list_customers", { p_search: q || null, p_limit: 100 }),
    db().from("blocked_emails").select("email, created_at").order("created_at", { ascending: false }).limit(200),
  ]);
  const rows = must(list) as Customer[], blocked = must(blockedRes) ?? [];
  return (
    <div>
      <PageTitle title="Customers" sub="Newest first, up to 100. Pages are this UTC month." />
      <Notice sp={sp} />
      <form className="mb-4 flex gap-2">
        <div className="relative w-full max-w-sm">
          <Search className="absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted" aria-hidden />
          <input name="q" defaultValue={q} placeholder="Search email or name" aria-label="Search customers" className="input rounded-full border-transparent pl-9" />
        </div>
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
                  <Link href={`/admin/customers/${c.user_id}`} className="font-medium hover:text-accent">{c.email ?? c.user_id}</Link>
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

      <div className="mt-6">
        <Section title="Blocked emails" sub="These can never sign up or sign in again, with email or Google. Block one when deleting a customer.">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead><tr><th className="th">Email</th><th className="th">Blocked</th><th className="th"><span className="sr-only">Actions</span></th></tr></thead>
              <tbody>
                {blocked.map((b) => (
                  <tr key={b.email} className="hover:bg-side">
                    <td className="td">{b.email}</td>
                    <td className="td">{day(b.created_at)}</td>
                    <td className="td text-right">
                      <form action={unblockEmail}>
                        <input type="hidden" name="email" value={b.email} />
                        <Back to="/admin/customers" />
                        <ConfirmButton className="btn" message={`Let ${b.email} sign up again?`}>Unblock</ConfirmButton>
                      </form>
                    </td>
                  </tr>
                ))}
                {blocked.length === 0 && <tr><td className="td text-muted" colSpan={3}>None.</td></tr>}
              </tbody>
            </table>
          </div>
        </Section>
      </div>
    </div>
  );
}

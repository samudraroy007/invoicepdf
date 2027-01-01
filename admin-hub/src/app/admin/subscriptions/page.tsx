import Link from "next/link";
import { cancelPlan } from "@/app/admin/actions";
import { ConfirmButton } from "@/components/ConfirmButton";
import { Back, Badge, Notice, PageTitle } from "@/components/ui";
import { requireAdmin } from "@/lib/auth";
import { day, param } from "@/lib/format";
import { db, emailsFor, must } from "@/lib/supabase";

const LIVE = ["authenticated", "active", "pending"];
const FILTERS = ["live", "halted", "cancelled", "all"] as const;

export default async function Subscriptions(props: PageProps<"/admin/subscriptions">) {
  await requireAdmin();
  const sp = await props.searchParams;
  const show = FILTERS.find((f) => f === param(sp.show)) ?? "live";
  let q = db().from("subscriptions").select("*").order("created_at", { ascending: false }).limit(200);
  if (show === "live") q = q.in("status", LIVE);
  else if (show !== "all") q = q.eq("status", show);
  const subs = must(await q) ?? [];
  const emails = await emailsFor(subs.map((s) => s.user_id));

  return (
    <div>
      <PageTitle title="Subscriptions" sub="Newest 200. Cancelling here works like the customer's own Cancel button." />
      <Notice sp={sp} />
      <nav className="mb-4 flex flex-wrap gap-2" aria-label="Filter">
        {FILTERS.map((f) => (
          <Link key={f} href={`/admin/subscriptions?show=${f}`} aria-current={f === show ? "page" : undefined} className={`capitalize ${f === show ? "btn-primary" : "btn"}`}>
            {f}
          </Link>
        ))}
      </nav>
      <div className="card overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr><th className="th">Customer</th><th className="th">Plan</th><th className="th">Status</th><th className="th">Period ends</th><th className="th">Started</th><th className="th"><span className="sr-only">Actions</span></th></tr>
          </thead>
          <tbody>
            {subs.map((s) => (
              <tr key={s.id} className="hover:bg-side">
                <td className="td">
                  <Link href={`/admin/customers/${s.user_id}`} className="hover:text-accent">{emails.get(s.user_id) ?? s.user_id}</Link>
                  <div className="font-mono text-xs text-muted">{s.provider_subscription_id}</div>
                </td>
                <td className="td">{s.plan} <span className="text-xs text-muted">({s.monthly_page_limit} pages)</span></td>
                <td className="td"><Badge value={s.status} />{s.cancel_at_period_end && <div className="text-xs text-muted">cancels at period end</div>}</td>
                <td className="td">{day(s.current_period_end)}</td>
                <td className="td">{day(s.created_at)}</td>
                <td className="td text-right">
                  {LIVE.includes(s.status) && !s.cancel_at_period_end && (
                    <form action={cancelPlan}>
                      <input type="hidden" name="id" value={s.id} />
                      <Back to="/admin/subscriptions" />
                      <ConfirmButton
                        className="btn-danger"
                        message={`Cancel ${emails.get(s.user_id) ?? "this customer"}'s ${s.plan} plan? ${s.status === "active" ? "They keep it until the paid period ends." : "It ends now."}`}
                      >
                        Cancel
                      </ConfirmButton>
                    </form>
                  )}
                </td>
              </tr>
            ))}
            {subs.length === 0 && <tr><td className="td text-muted" colSpan={6}>None.</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}

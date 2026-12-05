import { notFound } from "next/navigation";
import { cancelPlan } from "@/app/admin/actions";
import type { Customer } from "@/app/admin/customers/page";
import { ConfirmButton } from "@/components/ConfirmButton";
import { Back, Badge, Notice, PageTitle } from "@/components/ui";
import { requireAdmin } from "@/lib/auth";
import { day, when } from "@/lib/format";
import { db, must } from "@/lib/supabase";

const LIVE = ["authenticated", "active", "pending"];

export default async function CustomerDetail(props: PageProps<"/admin/customers/[id]">) {
  await requireAdmin();
  const { id } = await props.params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const sp = await props.searchParams;
  const [list, auth, subsRes, docsRes] = await Promise.all([
    db().rpc("admin_list_customers", { p_user: id, p_limit: 1 }),
    db().auth.admin.getUserById(id),
    db().from("subscriptions").select("*").eq("user_id", id).order("created_at", { ascending: false }),
    db().from("documents").select("id, file_name, kind, pages, status, error, created_at").eq("user_id", id).order("created_at", { ascending: false }).limit(50),
  ]);
  const c = (must(list) as Customer[])[0];
  if (!c) notFound();
  const subs = must(subsRes) ?? [], docs = must(docsRes) ?? [];
  const user = auth.data.user;
  const here = `/admin/customers/${id}`;

  return (
    <div className="space-y-6">
      <div>
        <PageTitle
          title={c.email ?? id}
          sub={<>{c.full_name ?? "No name"} · joined {day(c.created_at)} · last sign-in {when(user?.last_sign_in_at)} · {user?.app_metadata?.providers?.join(", ") ?? "-"}</>}
        />
        <Notice sp={sp} />
        <p className="text-sm">
          Plan: <strong>{c.plan ?? "free"}</strong> <Badge value={c.plan_status} /> · Pages this month: <strong>{c.pages_this_month}</strong> · Documents:{" "}
          <strong>{c.documents}</strong>
        </p>
      </div>

      <section>
        <h2 className="font-semibold mb-2">Subscriptions</h2>
        <div className="card overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr><th className="th">Plan</th><th className="th">Status</th><th className="th">Pages / month</th><th className="th">Period ends</th><th className="th">Razorpay id</th><th className="th"><span className="sr-only">Actions</span></th></tr>
            </thead>
            <tbody>
              {subs.map((s) => (
                <tr key={s.id}>
                  <td className="td">{s.plan}</td>
                  <td className="td"><Badge value={s.status} />{s.cancel_at_period_end && <div className="text-xs text-muted">cancels at period end</div>}</td>
                  <td className="td tabular-nums">{s.monthly_page_limit}</td>
                  <td className="td">{day(s.current_period_end)}</td>
                  <td className="td font-mono text-xs">{s.provider_subscription_id}</td>
                  <td className="td text-right">
                    {LIVE.includes(s.status) && !s.cancel_at_period_end && (
                      <form action={cancelPlan}>
                        <input type="hidden" name="id" value={s.id} />
                        <Back to={here} />
                        <ConfirmButton
                          className="btn-danger"
                          message={`Cancel ${c.email}'s ${s.plan} plan? ${s.status === "active" ? "They keep it until the paid period ends." : "It ends now."}`}
                        >
                          Cancel plan
                        </ConfirmButton>
                      </form>
                    )}
                  </td>
                </tr>
              ))}
              {subs.length === 0 && <tr><td className="td text-muted" colSpan={6}>Never subscribed.</td></tr>}
            </tbody>
          </table>
        </div>
      </section>

      <section>
        <h2 className="font-semibold mb-2">Latest documents</h2>
        <div className="card overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr><th className="th">File</th><th className="th">Kind</th><th className="th">Pages</th><th className="th">Status</th><th className="th">Uploaded</th></tr>
            </thead>
            <tbody>
              {docs.map((d) => (
                <tr key={d.id}>
                  <td className="td">{d.file_name}{d.error && <div className="text-xs text-red">{d.error}</div>}</td>
                  <td className="td">{d.kind.replace("_", " ")}</td>
                  <td className="td tabular-nums">{d.pages}</td>
                  <td className="td"><Badge value={d.status} /></td>
                  <td className="td">{when(d.created_at)}</td>
                </tr>
              ))}
              {docs.length === 0 && <tr><td className="td text-muted" colSpan={5}>No documents.</td></tr>}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

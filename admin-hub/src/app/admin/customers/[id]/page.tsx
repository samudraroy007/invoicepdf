import { notFound } from "next/navigation";
import { cancelPlan, deleteCustomer, endPlanNow, grantPlan, resetPageLimit } from "@/app/admin/actions";
import type { Customer } from "@/app/admin/customers/page";
import { ConfirmButton } from "@/components/ConfirmButton";
import { Back, Badge, Notice, PageTitle } from "@/components/ui";
import { requireAdmin } from "@/lib/auth";
import { day, when } from "@/lib/format";
import { MANUAL_PLAN_ID, PLAN_PAGES } from "@/lib/plans";
import { razorpay } from "@/lib/razorpay";
import { pagesReset } from "@/lib/resets";
import { db, must } from "@/lib/supabase";

const LIVE = ["authenticated", "active", "pending"];

type Invoice = { id: string; subscription_id: string; payment_id: string | null; status: string; amount: number; amount_paid: number; currency: string;
  issued_at: number | null; paid_at: number | null; billing_start: number | null; billing_end: number | null; short_url: string | null; created_at: number };
type Payment = { id: string; status: string; method: string; amount_refunded: number; refund_status: string | null; error_description: string | null; fee: number | null };

// Razorpay amounts are in the smallest unit (paise, cents, pence): all our currencies have 2 decimals.
const money = (n: number | null | undefined, cur: string) =>
  n == null ? "-" : new Intl.NumberFormat("en-GB", { style: "currency", currency: cur }).format(n / 100);
const unix = (t: number | null | undefined) => (t ? new Date(t * 1000).toISOString() : null);

/** Every invoice Razorpay has for these subscriptions, newest first, each with its payment. Razorpay is the record of money. */
async function payments(subIds: string[]) {
  const lists = await Promise.all(subIds.map((id) => razorpay<{ items: Invoice[] }>(`/invoices?subscription_id=${encodeURIComponent(id)}&count=100`)));
  const invoices = lists.flatMap((l) => l.items).sort((a, b) => b.created_at - a.created_at);
  const paid = await Promise.all(invoices.map((i) => (i.payment_id ? razorpay<Payment>(`/payments/${encodeURIComponent(i.payment_id)}`) : null)));
  return invoices.map((inv, i) => ({ inv, pay: paid[i] }));
}

export default async function CustomerDetail(props: PageProps<"/admin/customers/[id]">) {
  await requireAdmin();
  const { id } = await props.params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const sp = await props.searchParams;
  const [list, auth, subsRes, docsRes, givenBack] = await Promise.all([
    db().rpc("admin_list_customers", { p_user: id, p_limit: 1 }),
    db().auth.admin.getUserById(id),
    db().from("subscriptions").select("*").eq("user_id", id).order("created_at", { ascending: false }),
    db().from("documents").select("id, file_name, kind, pages, status, error, created_at").eq("user_id", id).order("created_at", { ascending: false }).limit(50),
    pagesReset(id),
  ]);
  const c = (must(list) as Customer[])[0];
  if (!c) notFound();
  const subs = must(subsRes) ?? [], docs = must(docsRes) ?? [];
  const user = auth.data.user;
  const razorpaySubs = subs.filter((s) => s.provider_plan_id !== MANUAL_PLAN_ID).map((s) => s.provider_subscription_id as string);
  const [txns, eventsRes] = await Promise.all([
    payments(razorpaySubs).then((rows) => ({ rows, error: null }), (e: Error) => ({ rows: [], error: e.message })),
    db().from("billing_events").select("event_type, payload, received_at, error").eq("user_id", id).order("received_at", { ascending: false }).limit(100),
  ]);
  const events = must(eventsRes) ?? [];
  const here = `/admin/customers/${id}`;
  const live = subs.find((s) => LIVE.includes(s.status));
  const given = live?.provider_plan_id === MANUAL_PLAN_ID ? live : null;
  const defaultUntil = (given?.current_period_end ?? new Date(Date.now() + 30 * 86_400_000).toISOString()).slice(0, 10);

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
        <h2 className="font-semibold mb-2">Page limit</h2>
        <form action={resetPageLimit} className="card flex flex-wrap items-center gap-3 p-4">
          <input type="hidden" name="user_id" value={id} />
          <Back to={here} />
          <p className="flex-1 text-sm">
            <strong>{Math.max(0, c.pages_this_month - givenBack)}</strong> pages used {givenBack > 0 ? "since the last reset" : "this month"}.
            <span className="block text-xs text-muted">A reset gives them their full limit again for this month (UTC). Their plan and price don&apos;t change.</span>
          </p>
          <ConfirmButton className="btn-primary" message={`Reset ${c.email}'s page limit for this month?`}>Reset page limit</ConfirmButton>
        </form>
      </section>

      <section>
        <h2 className="font-semibold mb-2">{given ? "Change given plan" : "Give a plan"}</h2>
        {live && !given ? (
          <p className="text-sm text-muted">They pay through Razorpay. Use End now below first if you want to give them a plan instead.</p>
        ) : (
          <form action={grantPlan} className="card flex flex-wrap items-end gap-3 p-4">
            <input type="hidden" name="user_id" value={id} />
            <Back to={here} />
            <label className="text-sm">
              Plan
              <select name="plan" defaultValue={given?.plan ?? "pro"} className="input mt-1 block">
                {Object.entries(PLAN_PAGES).map(([p, n]) => <option key={p} value={p}>{p} ({n} pages / month)</option>)}
              </select>
            </label>
            <label className="text-sm">
              Premium until (UTC, end of day)
              <input type="date" name="until" required defaultValue={defaultUntil} min={new Date().toISOString().slice(0, 10)} className="input mt-1 block" />
            </label>
            <button type="submit" className="btn-primary">{given ? "Save" : "Give plan"}</button>
            <p className="w-full text-xs text-muted">Free, no Razorpay charge. It ends by itself on that date and they go back to the free allowance.</p>
          </form>
        )}
      </section>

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
                  <td className="td font-mono text-xs">{s.provider_plan_id === MANUAL_PLAN_ID ? <span className="font-sans">given by admin</span> : s.provider_subscription_id}</td>
                  <td className="td text-right space-y-2">
                    {LIVE.includes(s.status) && (
                      <form action={endPlanNow}>
                        <input type="hidden" name="id" value={s.id} />
                        <Back to={here} />
                        <ConfirmButton className="btn-danger" message={`End ${c.email}'s ${s.plan} plan right now? They drop to the free allowance at once${s.provider_plan_id === MANUAL_PLAN_ID ? "" : ", with no automatic refund"}.`}>
                          End now
                        </ConfirmButton>
                      </form>
                    )}
                    {LIVE.includes(s.status) && !s.cancel_at_period_end && s.provider_plan_id !== MANUAL_PLAN_ID && (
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
        <h2 className="font-semibold mb-2">Payments</h2>
        <p className="text-sm text-muted mb-2">Live from Razorpay: every invoice on their subscriptions and the payment for it.</p>
        {txns.error && <p role="alert" className="mb-2 rounded-lg bg-red-soft px-3 py-2 text-sm text-red">Couldn&apos;t load from Razorpay: {txns.error}</p>}
        <div className="card overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr><th className="th">Date</th><th className="th">Amount</th><th className="th">Status</th><th className="th">Period</th><th className="th">Payment</th><th className="th">Refunded</th><th className="th">Receipt</th></tr>
            </thead>
            <tbody>
              {txns.rows.map(({ inv, pay }) => (
                <tr key={inv.id}>
                  <td className="td">{when(unix(inv.paid_at ?? inv.issued_at ?? inv.created_at))}</td>
                  <td className="td tabular-nums">{money(inv.amount, inv.currency)}{inv.amount_paid !== inv.amount && <div className="text-xs text-muted">paid {money(inv.amount_paid, inv.currency)}</div>}</td>
                  <td className="td"><Badge value={inv.status} /></td>
                  <td className="td">{day(unix(inv.billing_start))} - {day(unix(inv.billing_end))}</td>
                  <td className="td">
                    {pay ? <>{pay.method} <Badge value={pay.status} /><div className="font-mono text-xs text-muted">{pay.id}</div>{pay.error_description && <div className="text-xs text-red">{pay.error_description}</div>}</> : <span className="text-muted">-</span>}
                    <div className="font-mono text-xs text-muted">{inv.subscription_id} · {inv.id}</div>
                  </td>
                  <td className="td tabular-nums">{pay?.amount_refunded ? <>{money(pay.amount_refunded, inv.currency)} <span className="text-xs text-muted">{pay.refund_status}</span></> : "-"}</td>
                  <td className="td">{inv.short_url ? <a href={inv.short_url} target="_blank" rel="noreferrer" className="hover:underline">Open</a> : "-"}</td>
                </tr>
              ))}
              {!txns.error && txns.rows.length === 0 && <tr><td className="td text-muted" colSpan={7}>No payments.</td></tr>}
            </tbody>
          </table>
        </div>

        <h3 className="font-semibold mt-6 mb-2">Billing events</h3>
        <p className="text-sm text-muted mb-2">What Razorpay told us, newest 100 (charges, failures, cancellations).</p>
        <div className="card overflow-x-auto">
          <table className="w-full text-sm">
            <thead><tr><th className="th">Received</th><th className="th">Event</th><th className="th">Subscription status</th><th className="th">Problem</th></tr></thead>
            <tbody>
              {events.map((e, i) => (
                <tr key={i}>
                  <td className="td">{when(e.received_at)}</td>
                  <td className="td">{e.event_type}</td>
                  <td className="td"><Badge value={e.payload?.payload?.subscription?.entity?.status} /></td>
                  <td className="td text-red">{e.error ?? ""}</td>
                </tr>
              ))}
              {events.length === 0 && <tr><td className="td text-muted" colSpan={4}>None.</td></tr>}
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

      <section>
        <h2 className="font-semibold mb-2 text-red">Delete customer</h2>
        <form action={deleteCustomer} className="card space-y-3 p-4">
          <input type="hidden" name="user_id" value={id} />
          <Back to={here} />
          <p className="text-sm">
            Deletes the account and everything in it: documents, PDFs, exports, usage and plans. A Razorpay plan is cancelled
            first, so they aren&apos;t charged again. This can&apos;t be undone.
          </p>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" name="block" /> Also block this email forever (no new account, with email or Google)
          </label>
          <label className="block text-sm">
            Type <strong>{c.email}</strong> to confirm
            <input name="confirm" required autoComplete="off" className="input mt-1 block w-80" />
          </label>
          <ConfirmButton className="btn-danger" message={`Permanently delete ${c.email} and all their data? This can't be undone.`}>
            Delete customer
          </ConfirmButton>
        </form>
      </section>
    </div>
  );
}

import { PageTitle } from "@/components/ui";
import { requireAdmin } from "@/lib/auth";
import { when } from "@/lib/format";
import { db, emailsFor, must } from "@/lib/supabase";

type Entry = { id: string; action: string; target_user_id: string | null; metadata: Record<string, unknown>; created_at: string; admin_users: { email: string } | null };

export default async function AuditLog() {
  await requireAdmin();
  const logs = must(
    await db().from("admin_audit_logs").select("id, action, target_user_id, metadata, created_at, admin_users(email)").order("created_at", { ascending: false }).limit(200),
  ) as unknown as Entry[];
  const emails = await emailsFor(logs.map((l) => l.target_user_id));
  return (
    <div>
      <PageTitle title="Audit log" sub="Newest 200 admin actions: sign-ins, cancelled plans, admin changes." />
      <div className="card overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr><th className="th">When</th><th className="th">Admin</th><th className="th">Action</th><th className="th">Target</th><th className="th">Details</th></tr>
          </thead>
          <tbody>
            {logs.map((l) => (
              <tr key={l.id} className="hover:bg-side">
                <td className="td whitespace-nowrap">{when(l.created_at)}</td>
                <td className="td">{l.admin_users?.email ?? "-"}</td>
                <td className="td font-mono text-xs">{l.action}</td>
                <td className="td">{l.target_user_id ? emails.get(l.target_user_id) ?? l.target_user_id : "-"}</td>
                <td className="td font-mono text-xs text-muted break-all">{JSON.stringify(l.metadata)}</td>
              </tr>
            ))}
            {logs.length === 0 && <tr><td className="td text-muted" colSpan={5}>Nothing yet.</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}

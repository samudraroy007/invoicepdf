import { addAdmin, setAdminActive } from "@/app/admin/actions";
import { ConfirmButton } from "@/components/ConfirmButton";
import { Back, Badge, Notice, PageTitle } from "@/components/ui";
import { requireAdmin, type Admin } from "@/lib/auth";
import { day } from "@/lib/format";
import { db, must } from "@/lib/supabase";

export default async function Admins(props: PageProps<"/admin/admins">) {
  const me = await requireAdmin();
  const sp = await props.searchParams;
  const admins = must(await db().from("admin_users").select("*").order("created_at")) as Admin[];
  const superadmin = me.role === "superadmin";

  return (
    <div>
      <PageTitle title="Admin users" sub="Who can sign in to this hub. Everyone signs in with Google and a 2-step code." />
      <Notice sp={sp} />
      {superadmin && (
        <form action={addAdmin} className="card p-4 mb-6 flex flex-wrap items-end gap-3">
          <Back to="/admin/admins" />
          <label className="text-sm">
            <span className="mb-1.5 block font-medium">Google email</span>
            <input name="email" type="email" required className="input w-72 max-w-full" placeholder="name@gmail.com" />
          </label>
          <label className="text-sm">
            <span className="mb-1.5 block font-medium">Role</span>
            <select name="role" className="input w-auto">
              <option value="admin">admin</option>
              <option value="superadmin">superadmin (can manage admins)</option>
            </select>
          </label>
          <button className="btn-primary">Add or change role</button>
          <p className="w-full text-xs text-muted">The person must have signed in once with Google (on the main app, or here) so their account exists.</p>
        </form>
      )}
      <div className="card overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr><th className="th">Email</th><th className="th">Role</th><th className="th">Access</th><th className="th">Added</th><th className="th"><span className="sr-only">Actions</span></th></tr>
          </thead>
          <tbody>
            {admins.map((a) => (
              <tr key={a.id} className="hover:bg-side">
                <td className="td">{a.email}{a.id === me.id && <span className="text-xs text-muted"> (you)</span>}</td>
                <td className="td">{a.role}</td>
                <td className="td"><Badge value={a.is_active ? "active" : "off"} /></td>
                <td className="td">{day(a.created_at)}</td>
                <td className="td text-right">
                  {superadmin && a.id !== me.id && (
                    <form action={setAdminActive}>
                      <input type="hidden" name="id" value={a.id} />
                      <input type="hidden" name="active" value={String(!a.is_active)} />
                      <Back to="/admin/admins" />
                      <ConfirmButton
                        className={a.is_active ? "btn-danger" : "btn"}
                        message={a.is_active ? `Turn off ${a.email}'s access? They are signed out on their next click.` : `Let ${a.email} sign in again?`}
                      >
                        {a.is_active ? "Turn off" : "Turn on"}
                      </ConfirmButton>
                    </form>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

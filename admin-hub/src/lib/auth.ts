import type { SupabaseClient } from "@supabase/supabase-js";
import { redirect } from "next/navigation";
import { db, sessionClient } from "@/lib/supabase";

export type Admin = { id: string; user_id: string; email: string; role: "admin" | "superadmin"; is_active: boolean; created_at: string };

/** The active admin row for this auth user, or null. Read with the service role: browser roles can't see admin_users. */
export async function findActiveAdmin(userId: string): Promise<Admin | null> {
  const { data, error } = await db().from("admin_users").select("*").eq("user_id", userId).eq("is_active", true).maybeSingle();
  if (error) console.error(`[admin] admin_users lookup failed: ${error.message}`);
  return data ?? null; // fail closed
}

/** True only when the session passed a second factor (TOTP). Passing the JWT makes the auth server check it. */
export async function hasAal2(supabase: SupabaseClient) {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) return false;
  const { data } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel(session.access_token);
  return data?.currentLevel === "aal2";
}

/** The signed-in admin, or null. allowAal1: only for the 2FA routes, which run before the second factor. */
export async function currentAdmin({ allowAal1 = false } = {}) {
  const supabase = await sessionClient();
  const { data: { user } } = await supabase.auth.getUser();
  const found = user ? await findActiveAdmin(user.id) : null;
  const admin = found && (allowAal1 || (await hasAal2(supabase))) ? found : null;
  return { supabase, admin };
}

/** For pages and server actions: the admin (with 2FA), or off to the login page. The proxy checks too; this is the second lock. */
export async function requireAdmin(role?: "superadmin") {
  const { admin } = await currentAdmin();
  if (!admin) redirect("/admin/login?reason=session");
  if (role && admin.role !== role) throw new Error("Only a superadmin can do this.");
  return admin;
}

/** Best effort: a failed audit write is logged, never blocks the action that already happened. */
export async function audit(admin: Pick<Admin, "id">, action: string, targetUserId: string | null, metadata: Record<string, unknown> = {}) {
  const { error } = await db().from("admin_audit_logs").insert({ admin_id: admin.id, action, target_user_id: targetUserId, metadata });
  if (error) console.error(`[admin audit] ${action}: ${error.message}`);
}

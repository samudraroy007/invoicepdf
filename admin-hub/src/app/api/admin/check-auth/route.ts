import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { currentAdmin } from "@/lib/auth";
import { ACTIVITY_COOKIE_NAME, INACTIVITY_TIMEOUT_MS } from "@/lib/paths";

// Used by useInactivityLogout's "Stay signed in". Never rescues a session that is already past the idle deadline.
export async function GET() {
  const { admin, supabase } = await currentAdmin();
  if (!admin) return NextResponse.json({ authenticated: false });

  const last = Number((await cookies()).get(ACTIVITY_COOKIE_NAME)?.value);
  if (Number.isFinite(last) && last > 0 && Date.now() - last >= INACTIVITY_TIMEOUT_MS) {
    await supabase.auth.signOut({ scope: "local" }).catch(() => undefined);
    const res = NextResponse.json({ authenticated: false });
    res.cookies.set(ACTIVITY_COOKIE_NAME, "", { path: "/", maxAge: 0 });
    return res;
  }
  return NextResponse.json({ authenticated: true, adminUser: { id: admin.id, role: admin.role, email: admin.email } });
}

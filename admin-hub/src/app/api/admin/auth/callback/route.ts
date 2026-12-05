import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { audit, findActiveAdmin } from "@/lib/auth";
import { ACTIVITY_COOKIE_NAME, NEXT_COOKIE_NAME, isSafeNextPath } from "@/lib/paths";
import { requestOrigin, sessionClient } from "@/lib/supabase";

export async function GET(request: Request) {
  const origin = requestOrigin(request);
  const fail = (msg: string) => NextResponse.redirect(`${origin}/admin/login?error=${encodeURIComponent(msg)}`);
  const code = new URL(request.url).searchParams.get("code");
  if (!code) return fail("No auth code received");

  const jar = await cookies();
  const stored = jar.get(NEXT_COOKIE_NAME)?.value;
  jar.set(NEXT_COOKIE_NAME, "", { path: "/", maxAge: 0 });

  const supabase = await sessionClient();
  const { data, error } = await supabase.auth.exchangeCodeForSession(code);
  if (error || !data.user) return fail(error?.message ?? "Failed to exchange code");

  const admin = await findActiveAdmin(data.user.id);
  if (!admin) {
    await supabase.auth.signOut({ scope: "local" });
    return fail("Not authorized. Ask a superadmin to add your Google account.");
  }

  await audit(admin, "admin.login", admin.user_id, { provider: "google" });
  jar.set(ACTIVITY_COOKIE_NAME, String(Date.now()), { path: "/", maxAge: 30 * 24 * 60 * 60, sameSite: "lax" });
  // Next stop is /admin/mfa: the proxy sends anyone without 2FA there first.
  return NextResponse.redirect(`${origin}${isSafeNextPath(stored) ? stored : "/admin/dashboard"}`);
}

import { NextResponse } from "next/server";
import { NEXT_COOKIE_NAME, isSafeNextPath } from "@/lib/paths";
import { requestOrigin, sessionClient } from "@/lib/supabase";

// Google is the only admin sign-in. Starts the OAuth flow; Supabase sends the browser back to /api/admin/auth/callback.
export async function GET(request: Request) {
  const origin = requestOrigin(request);
  const url = new URL(request.url);
  if (url.searchParams.get("provider") !== "google") return NextResponse.redirect(`${origin}/admin/login`);

  const supabase = await sessionClient();
  const { data, error } = await supabase.auth.signInWithOAuth({
    provider: "google",
    options: { redirectTo: `${origin}/api/admin/auth/callback`, queryParams: { prompt: "select_account" } }, // always ask which Google account
  });
  if (error || !data.url) {
    return NextResponse.redirect(`${origin}/admin/login?error=${encodeURIComponent(error?.message ?? "Google sign-in failed")}`);
  }

  const res = NextResponse.redirect(data.url, 302);
  // Carry the post-login page through Google in a short-lived cookie (redirectTo can't reliably carry params).
  const next = url.searchParams.get("next");
  if (isSafeNextPath(next)) res.cookies.set(NEXT_COOKIE_NAME, next, { path: "/", maxAge: 5 * 60, sameSite: "lax" });
  return res;
}

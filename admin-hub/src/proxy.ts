import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { findActiveAdmin, hasAal2 } from "@/lib/auth";
import { ACTIVITY_COOKIE_NAME, INACTIVITY_TIMEOUT_MS, isSafeNextPath } from "@/lib/paths";
import { SUPABASE_KEY, SUPABASE_URL } from "@/lib/supabase";

// Every /admin page: signed in with Google, listed in admin_users, passed 2FA, and active in the last 15 minutes.
// Pages and server actions check again with requireAdmin().

function readActivityTs(request: NextRequest): number | null {
  const ms = Number(request.cookies.get(ACTIVITY_COOKIE_NAME)?.value);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

// Long-lived on purpose: expiry is the timestamp inside, so a stale cookie still proves idleness.
const seedActivity = (res: NextResponse) =>
  res.cookies.set(ACTIVITY_COOKIE_NAME, String(Date.now()), { path: "/", maxAge: 30 * 24 * 60 * 60, sameSite: "lax" });
const clearActivity = (res: NextResponse) => res.cookies.set(ACTIVITY_COOKIE_NAME, "", { path: "/", maxAge: 0 });

// The Supabase client buffers refreshed/cleared auth cookies on state.response; copy them onto a redirect.
function copySupabaseCookies(from: NextResponse, to: NextResponse) {
  for (const c of from.cookies.getAll()) if (c.name !== ACTIVITY_COOKIE_NAME) to.cookies.set(c);
}

export async function proxy(request: NextRequest) {
  const state = { response: NextResponse.next({ request }) };
  const supabase = createServerClient(SUPABASE_URL, SUPABASE_KEY, {
    cookies: {
      getAll: () => request.cookies.getAll(),
      setAll(list) {
        list.forEach(({ name, value }) => request.cookies.set(name, value));
        state.response = NextResponse.next({ request });
        list.forEach(({ name, value, options }) => state.response.cookies.set(name, value, options));
      },
    },
  });
  const { data: { user } } = await supabase.auth.getUser();

  const { pathname, search } = request.nextUrl;
  const isLoginPage = pathname === "/admin/login";
  const lastActivity = readActivityTs(request);
  const idleExpired = lastActivity !== null && Date.now() - lastActivity >= INACTIVITY_TIMEOUT_MS;
  const nextPath = isSafeNextPath(pathname + search) ? pathname + search : null;

  const toLogin = (reason: string) => {
    const url = request.nextUrl.clone();
    url.pathname = "/admin/login";
    url.search = "";
    url.searchParams.set("reason", reason);
    if (nextPath) url.searchParams.set("next", nextPath);
    const redirect = NextResponse.redirect(url);
    copySupabaseCookies(state.response, redirect);
    clearActivity(redirect);
    return redirect;
  };
  // scope "local": end only this browser's admin session, not the person's InvoicePulls session elsewhere.
  const signOut = () => supabase.auth.signOut({ scope: "local" }).catch(() => undefined);

  if (!isLoginPage) {
    if (!user) return toLogin("session");
    if (!(await findActiveAdmin(user.id))) {
      await signOut();
      return toLogin("session");
    }
    if (idleExpired) {
      await signOut();
      return toLogin("inactive");
    }
    if (lastActivity === null) seedActivity(state.response);

    // Every admin page needs the second factor (TOTP); /admin/mfa is where they give it.
    const onMfaPage = pathname === "/admin/mfa";
    const aal2 = await hasAal2(supabase);
    if (aal2 === onMfaPage) {
      const url = request.nextUrl.clone();
      url.search = "";
      url.pathname = aal2 ? "/admin/dashboard" : "/admin/mfa";
      if (!aal2 && nextPath) url.searchParams.set("next", nextPath);
      const redirect = NextResponse.redirect(url);
      copySupabaseCookies(state.response, redirect);
      return redirect;
    }
  }

  if (isLoginPage && user && (await findActiveAdmin(user.id))) {
    if (idleExpired) {
      await signOut();
      return toLogin("inactive");
    }
    const requested = request.nextUrl.searchParams.get("next");
    const url = new URL(isSafeNextPath(requested) ? requested : "/admin/dashboard", request.nextUrl.origin);
    const redirect = NextResponse.redirect(url);
    copySupabaseCookies(state.response, redirect);
    if (lastActivity === null) seedActivity(redirect);
    return redirect;
  }

  // Server clock for useInactivityLogout's skew correction (device clocks can be hours off).
  state.response.cookies.set("admin-hub-server-now", String(Date.now()), { path: "/", sameSite: "lax" });
  return state.response;
}

export const config = { matcher: ["/admin/:path*"] };

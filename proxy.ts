import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { bearerKey } from "@/lib/api-keys";
import { apiKeyPath, gate } from "@/lib/auth";
import { authConfigured, SUPABASE_KEY, SUPABASE_URL } from "@/lib/supabase/config";

/** Refreshes the Supabase session cookie on every app/API/auth request and keeps signed-out visitors out of /app and /api. */
export async function proxy(req: NextRequest) {
  const { pathname, search } = req.nextUrl;
  let res = NextResponse.next({ request: req });
  let signedIn = false;

  // API key requests: the route checks the key (lib/owner.ts). Keys reach only the API routes, never billing or account.
  if (authConfigured() && bearerKey(req.headers.get("authorization"))) {
    return apiKeyPath(pathname) ? res : NextResponse.json({ error: "API keys can't be used on this route." }, { status: 403 });
  }

  if (authConfigured()) {
    const sb = createServerClient(SUPABASE_URL, SUPABASE_KEY, {
      cookies: {
        getAll: () => req.cookies.getAll(),
        setAll: (list, headers) => {
          list.forEach(({ name, value }) => req.cookies.set(name, value));
          res = NextResponse.next({ request: req });
          list.forEach(({ name, value, options }) => res.cookies.set(name, value, options));
          Object.entries(headers).forEach(([k, v]) => res.headers.set(k, v));
        },
      },
    });
    // getClaims verifies the token's signature (and refreshes an expired one) rather than trusting the cookie.
    const { data } = await sb.auth.getClaims();
    signedIn = Boolean(data?.claims?.sub);
    // /app's layout trusts only getUser(). A JWT that still verifies but whose session was revoked would bounce
    // /login -> /app -> /login forever, so the auth pages ask the Auth server too before sending anyone to /app.
    if (signedIn && (pathname === "/login" || pathname === "/signup")) {
      const { data: u, error } = await sb.auth.getUser();
      signedIn = !error && Boolean(u?.user);
    }
  }

  const g = gate(pathname, search, signedIn, authConfigured(), process.env.NODE_ENV === "production");
  if (g.kind === "next") return res;
  const out = g.kind === "deny"
    ? NextResponse.json({ error: g.status === 401 ? "Log in to use this." : "Accounts are not configured on this server." }, { status: g.status })
    : NextResponse.redirect(new URL(
      g.kind === "app" ? "/app" : g.kind === "callback" ? `/auth/callback?code=${encodeURIComponent(g.code)}` : `/login?next=${encodeURIComponent(g.next)}`,
      req.url,
    ));
  res.cookies.getAll().forEach((c) => out.cookies.set(c)); // keep a refreshed session
  return out;
}

export const config = {
  matcher: [
    { source: "/", has: [{ type: "query", key: "code" }] }, // OAuth code that Supabase sent to the Site URL
    "/app/:path*", "/api/:path*", "/auth/:path*", "/login", "/signup", "/forgot-password", "/reset-password", "/verify-email",
  ],
};

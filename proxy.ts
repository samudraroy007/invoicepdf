import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { bearerKey } from "@/lib/api-keys";
import { apiKeyPath, gate } from "@/lib/auth";
import { csp } from "@/lib/csp";
import { rateLimited } from "@/lib/rate-limit";
import { authConfigured, SUPABASE_KEY, SUPABASE_URL } from "@/lib/supabase/config";

const tooMany = () => NextResponse.json({ error: "Too many requests. Wait a minute, then try again." }, { status: 429, headers: { "Retry-After": "60" } });

/** Every page gets a Content-Security-Policy with a fresh nonce, which Next.js reads from the request and puts on its scripts. */
export async function proxy(req: NextRequest) {
  if (req.nextUrl.pathname.startsWith("/api/")) return session(req);
  const policy = csp(crypto.randomUUID());
  req.headers.set("Content-Security-Policy", policy);
  const res = await session(req);
  res.headers.set("Content-Security-Policy", policy);
  return res;
}

const SESSION_PATH = /^\/(app|api|auth|login|signup|forgot-password|reset-password|verify-email|accept-terms)(\/|$)/;

/** Refreshes the Supabase session cookie on every app/API/auth request and keeps signed-out visitors out of /app and /api. */
async function session(req: NextRequest) {
  const { pathname, search } = req.nextUrl;
  let res = NextResponse.next({ request: req });
  if (!SESSION_PATH.test(pathname) && !(pathname === "/" && req.nextUrl.searchParams.has("code"))) return res; // public page
  let signedIn = false;

  // API key requests: the route checks the key (lib/owner.ts). Keys reach only the API routes, never billing or account.
  if (authConfigured() && bearerKey(req.headers.get("authorization"))) {
    if (await rateLimited(pathname, null, req.headers)) return tooMany();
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
    // Another website's page may not call the API with this visitor's session. Browsers set this header; pages can't.
    if (pathname.startsWith("/api/") && req.method !== "GET" && req.headers.get("sec-fetch-site") === "cross-site")
      return NextResponse.json({ error: "Requests from other sites aren't allowed." }, { status: 403 });
    // getClaims verifies the token's signature (and refreshes an expired one) rather than trusting the cookie.
    const { data } = await sb.auth.getClaims();
    signedIn = Boolean(data?.claims?.sub);
    if (signedIn && pathname.startsWith("/api/") && !pathname.startsWith("/api/webhooks/") && await rateLimited(pathname, data!.claims.sub, req.headers)) {
      const out = tooMany();
      res.cookies.getAll().forEach((c) => out.cookies.set(c)); // keep a refreshed session
      return out;
    }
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
  // Everything except static files, root files such as robots.txt, the worker (its own secret) and Netlify's functions.
  matcher: ["/((?!_next/static|_next/image|internal/|worker/|[^/]+\\.(?:ico|png|svg|jpg|txt|xml|webmanifest)$).*)"],
};

import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";

// Same Supabase project and env names as the main app.
export const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() ?? "";
export const SUPABASE_KEY = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY?.trim() ?? "";

let service: SupabaseClient | null = null;

/** Service-role client: bypasses RLS. Use only after requireAdmin(). Server only (the key has no NEXT_PUBLIC_). */
export function db() {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!SUPABASE_URL || !key) throw new Error("NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set");
  return (service ??= createClient(SUPABASE_URL, key, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } }));
}

/** The signed-in admin's cookie session, for route handlers, server components and server actions. */
export async function sessionClient() {
  if (!SUPABASE_URL || !SUPABASE_KEY) throw new Error("NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY must be set");
  const jar = await cookies();
  return createServerClient(SUPABASE_URL, SUPABASE_KEY, {
    cookies: {
      getAll: () => jar.getAll(),
      setAll: (list) => {
        try {
          list.forEach(({ name, value, options }) => jar.set(name, value, options));
        } catch {
          // Server components can't set cookies; the proxy already refreshed the session for this request.
        }
      },
    },
  });
}

/** Throws a query's error instead of showing empty data as if it were real. */
export function must<T>(r: { data: T; error: { message: string } | null }): T {
  if (r.error) throw new Error(r.error.message);
  return r.data;
}

/** Host the browser actually used (Vercel preview and production differ). */
export function requestOrigin(request: Request) {
  const host = (request.headers.get("x-forwarded-host") || request.headers.get("host") || "").split(",")[0].trim();
  if (!host) return new URL(request.url).origin;
  const proto = request.headers.get("x-forwarded-proto") || (host.includes("localhost") ? "http" : "https");
  return `${proto}://${host}`;
}

/** user_id → email for a page of rows (profiles has no FK to embed from subscriptions or jobs). */
export async function emailsFor(ids: (string | null)[]) {
  const unique = [...new Set(ids.filter((x): x is string => !!x))];
  if (!unique.length) return new Map<string, string>();
  const rows = must(await db().from("profiles").select("user_id, email").in("user_id", unique)) as { user_id: string; email: string | null }[];
  return new Map(rows.map((r) => [r.user_id, r.email ?? r.user_id]));
}

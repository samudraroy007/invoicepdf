import "server-only";
import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import { cache } from "react";
import { SUPABASE_KEY, SUPABASE_URL } from "./config";

/** Per-request client acting as the signed-in user (RLS applies). Server Components can't set cookies; the proxy refreshes them. */
export async function supabaseServer() {
  const jar = await cookies();
  return createServerClient(SUPABASE_URL, SUPABASE_KEY, {
    cookies: {
      getAll: () => jar.getAll(),
      setAll: (list) => {
        try { list.forEach(({ name, value, options }) => jar.set(name, value, options)); } catch { /* called from a Server Component */ }
      },
    },
  });
}

/** The verified user (checked with the Auth server, not just read from the cookie), or null.
 * cache(): one getUser() per server render (layout + page share it); React scopes the memo to that request's render,
 * so it never crosses requests. Route handlers and server actions aren't a render pass: there every call re-checks. */
export const currentUser = cache(async () => {
  const { data } = await (await supabaseServer()).auth.getUser();
  return data.user;
});

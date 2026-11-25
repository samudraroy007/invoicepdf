import "server-only";
import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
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

/** The verified user (checked with the Auth server, not just read from the cookie), or null. */
export async function currentUser() {
  const { data } = await (await supabaseServer()).auth.getUser();
  return data.user;
}

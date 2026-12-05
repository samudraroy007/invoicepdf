// Supabase project settings. Only the URL and the publishable (anon) key are used: both are safe in the browser,
// and every table is protected by RLS. The service-role key is read only by lib/supabase/admin.ts (server-only).

export const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
export const SUPABASE_KEY = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "";

/** True for a secret key pasted into a public variable: new-style sb_secret_… or a legacy JWT with role service_role. */
export function isSecretKey(key: string): boolean {
  if (key.startsWith("sb_secret_")) return true;
  try {
    const payload = JSON.parse(Buffer.from(key.split(".")[1] ?? "", "base64url").toString("utf8"));
    return payload?.role === "service_role";
  } catch {
    return false;
  }
}

if (SUPABASE_KEY && isSecretKey(SUPABASE_KEY))
  throw new Error("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY holds a secret/service-role key. Use the publishable (anon) key: public variables are sent to the browser.");

/** Accounts are on only when both settings are present. Without them the app runs as a local, single-user workspace in development. */
export const authConfigured = () => Boolean(SUPABASE_URL && SUPABASE_KEY);

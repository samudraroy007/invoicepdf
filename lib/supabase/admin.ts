import "server-only";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { RepoError } from "../repo/errors.ts";
import { isSecretKey, SUPABASE_URL } from "./config.ts";

// Trusted server-side client with the service-role key (bypasses RLS): for repository code only, never per-user auth.
// Built on first use, so importing this module never needs the secret. Errors never include the key.

export const ADMIN_OPTIONS = {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
} as const;

const fail = (why: string) => new RepoError("config", "supabase_admin", undefined, why);

/** Validates the URL and service-role key; throws a RepoError("config") whose message names the problem, not the value. */
export function checkAdminConfig(url: string, key: string | undefined) {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw fail("NEXT_PUBLIC_SUPABASE_URL is missing or not a valid URL.");
  }
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1"; // Supabase CLI
  if (!(u.protocol === "https:" || (local && u.protocol === "http:")) || u.username || u.password || u.search || u.hash)
    throw fail("NEXT_PUBLIC_SUPABASE_URL must be the project's https URL.");

  key = key?.trim();
  if (!key) throw fail("SUPABASE_SERVICE_ROLE_KEY is not set.");
  if (!isSecretKey(key)) throw fail("SUPABASE_SERVICE_ROLE_KEY is not a secret or service-role key.");

  // Legacy JWT keys name their project: it must be the one the URL points at.
  const ref = jwtRef(key);
  const host = u.hostname.match(/^([a-z0-9]+)\.supabase\.co$/)?.[1];
  if (ref && host && ref !== host) throw fail("SUPABASE_SERVICE_ROLE_KEY belongs to a different Supabase project than NEXT_PUBLIC_SUPABASE_URL.");
  return { url: u.origin, key };
}

function jwtRef(key: string): string | undefined {
  try {
    const ref = JSON.parse(Buffer.from(key.split(".")[1] ?? "", "base64url").toString("utf8"))?.ref;
    return typeof ref === "string" ? ref : undefined;
  } catch {
    return undefined;
  }
}

let client: SupabaseClient | undefined;

/** The single admin client. A configuration error is thrown on every call until fixed; nothing is cached on failure. */
export function supabaseAdmin(): SupabaseClient {
  if (client) return client;
  const { url, key } = checkAdminConfig(SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
  return (client = createClient(url, key, ADMIN_OPTIONS));
}

/** Tests only: forget the cached client. */
export const resetSupabaseAdmin = () => void (client = undefined);

// Per-minute request limits for the API, counted in Postgres because serverless instances share no memory.
import "server-only";
import { createHmac } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { defaultStore } from "./env.ts";
import { supabaseAdmin } from "./supabase/admin.ts";

/** null on the local JSON store (no limits). Mutable for tests only. */
export const limiter: { client: (() => Pick<SupabaseClient, "rpc">) | null } = {
  client: (process.env.DATA_STORE || defaultStore()) === "supabase" ? supabaseAdmin : null,
};

/** Routes that call a payment or accounting provider, a customer's webhook, or build a whole export. */
const COSTLY = /^\/api\/(billing|team|api-keys|hooks|inbound|accounting|export|account)(\/|$)/;
export const LIMITS = { costly: 30, api: 300, key: 600 }; // a 50-file upload is about 100 requests

/** The client's IP as Netlify saw it (Netlify overwrites this header), as a keyed hash so no address is stored. */
function ipBucket(h: Headers): string | null {
  const ip = h.get("x-nf-client-connection-ip"), secret = process.env.SUPABASE_SERVICE_ROLE_KEY;
  return ip && secret ? `ip:${createHmac("sha256", secret).update(ip).digest("hex").slice(0, 32)}` : null;
}

/** True when this request is over its limit. userId: the signed-in user, or null for an API-key request (limited by IP). */
export async function rateLimited(path: string, userId: string | null, h: Headers): Promise<boolean> {
  if (!limiter.client) return false;
  const costly = userId !== null && COSTLY.test(path);
  const bucket = userId ? `${costly ? "costly" : "api"}:${userId}` : ipBucket(h);
  if (!bucket) return false;
  try {
    const { data, error } = await limiter.client().rpc("hit_rate_limit", { p_bucket: bucket }).abortSignal(AbortSignal.timeout(2000));
    if (error) throw error;
    return (data as number) > (userId === null ? LIMITS.key : costly ? LIMITS.costly : LIMITS.api);
  } catch (e) {
    // Open on failure: page quotas and sign-in still apply, and an outage here must not lock every customer out.
    console.error(`[rate-limit] not counted: ${(e as { code?: string }).code ?? (e as Error).name}`);
    return false;
  }
}

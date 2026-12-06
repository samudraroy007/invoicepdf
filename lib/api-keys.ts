// API keys for the API plan and Business. Only a SHA-256 hash and a short prefix are stored: the key itself is shown
// once, when it is made. A key acts as its owner on the document, statement and export routes (lib/auth.ts apiKeyPath).
import { createHash, randomBytes } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { toRepoError } from "./repo/errors.ts";

type Db = Pick<SupabaseClient, "from">;
export type ApiKey = { id: string; name: string; prefix: string; created_at: string; last_used_at: string | null };

export const KEY_PREFIX = "ipk_";
const hash = (key: string) => createHash("sha256").update(key).digest("hex");
const KEY_SHAPE = /^ipk_[A-Za-z0-9_-]{43}$/;

/** The key, from "Authorization: Bearer ipk_…", or null. */
export function bearerKey(header: string | null): string | null {
  const m = header?.match(/^Bearer\s+(\S+)$/i);
  return m && KEY_SHAPE.test(m[1]) ? m[1] : null;
}

export async function createApiKey(db: Db, userId: string, name: string): Promise<{ key: string; row: ApiKey }> {
  const key = KEY_PREFIX + randomBytes(32).toString("base64url");
  const { data, error } = await db.from("api_keys")
    .insert({ user_id: userId, name, key_hash: hash(key), prefix: key.slice(0, 10) })
    .select("id, name, prefix, created_at, last_used_at");
  if (error) throw toRepoError("create_api_key", error);
  return { key, row: (data as ApiKey[])[0] };
}

export async function listApiKeys(db: Db, userId: string): Promise<ApiKey[]> {
  const { data, error } = await db.from("api_keys").select("id, name, prefix, created_at, last_used_at").eq("user_id", userId).is("revoked_at", null).order("created_at");
  if (error) throw toRepoError("list_api_keys", error);
  return data as ApiKey[];
}

export async function revokeApiKey(db: Db, userId: string, id: string): Promise<void> {
  const { error } = await db.from("api_keys").update({ revoked_at: new Date().toISOString() }).eq("user_id", userId).eq("id", id);
  if (error) throw toRepoError("revoke_api_key", error);
}

/** The owner of a live key, or null. Marks it used (best effort: a failed stamp never blocks the request). */
export async function apiKeyOwner(db: Db, key: string): Promise<string | null> {
  const { data, error } = await db.from("api_keys").select("id, user_id").eq("key_hash", hash(key)).is("revoked_at", null).limit(1);
  if (error) throw toRepoError("api_key_owner", error);
  const row = (data as { id: string; user_id: string }[])[0];
  if (!row) return null;
  await Promise.resolve(db.from("api_keys").update({ last_used_at: new Date().toISOString() }).eq("id", row.id)).catch(() => {});
  return row.user_id;
}

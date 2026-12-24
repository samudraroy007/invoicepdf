// The service-role client behind webhooks, emailed invoices and accounting connections, or null on the local JSON
// store, which has no accounts and so none of these. Mutable for tests only.
import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { entitledSubscription } from "./billing.ts";
import { defaultStore } from "./env.ts";
import { perksOf } from "./pricing.ts";
import { toRepoError } from "./repo/errors.ts";
import { supabaseAdmin } from "./supabase/admin.ts";

export const integrations: { client: (() => SupabaseClient) | null } = {
  client: (process.env.DATA_STORE || defaultStore()) === "supabase" ? supabaseAdmin : null,
};

/** Rows of a query, or a RepoError with no database text. */
export async function rows<T>(op: string, q: PromiseLike<{ data: unknown; error: unknown }>): Promise<T[]> {
  const { data, error } = await q;
  if (error) throw toRepoError(op, error);
  return (data ?? []) as T[];
}

/** What an owner's plan includes right now, for work with no signed-in request behind it. */
export const ownerPerks = async (userId: string) => perksOf((await entitledSubscription(integrations.client!, userId))?.plan ?? null);

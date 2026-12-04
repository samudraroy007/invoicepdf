// Which backend direct uploads run on. Only DATA_STORE=supabase has Storage to upload into and the intent tables; the local
// JSON store keeps the multipart POST /api/documents. Mutable for tests only.
import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { defaultStore } from "./env.ts";
import { supabaseAdmin } from "./supabase/admin.ts";

export const direct: { client: (() => SupabaseClient) | null } = {
  client: (process.env.DATA_STORE || defaultStore()) === "supabase" ? supabaseAdmin : null,
};

import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { cancelAllSubscriptions } from "./billing.ts";
import { files } from "./files.ts";
import { razorpay } from "./razorpay.ts";
import { repo } from "./repo/index.ts";
import { RepoError } from "./repo/errors.ts";
import { supabaseAdmin } from "./supabase/admin.ts";
import { UPLOAD_BUCKET } from "./uploads.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Removes every object under `<userId>/` in the private bucket: document PDFs and unfinished direct uploads, whose
 * rows would otherwise cascade away and leave the objects behind. Throws on any storage error.
 */
export async function removeUserObjects(client: SupabaseClient, userId: string) {
  if (!UUID.test(userId)) throw new RepoError("validation", "account.objects");
  const bucket = client.storage.from(UPLOAD_BUCKET);
  for (let round = 0; round < 1000; round++) {
    const { data, error } = await bucket.list(userId, { limit: 1000 });
    if (error) throw new RepoError("unavailable", "account.objects");
    if (!data?.length) return;
    const { error: e } = await bucket.remove(data.map((o) => `${userId}/${o.name}`));
    if (e) throw new RepoError("unavailable", "account.objects");
  }
  throw new RepoError("unavailable", "account.objects"); // never empties: stop instead of looping forever
}

/**
 * Permanently deletes the account and everything it owns. A paid plan is cancelled at Razorpay before anything is removed,
 * so a deleted account is never charged; if that fails, nothing is deleted. Files go next, so a failure leaves the account in place to
 * retry rather than an orphaned PDF nobody can delete; deleting the auth user then cascades every owned row
 * (profile, documents, invoices, jobs, exports, usage). Billing events keep a null user, for tax records.
 */
export async function deleteAccount(userId: string, admin: SupabaseClient = supabaseAdmin()) {
  if (!UUID.test(userId)) throw new RepoError("validation", "account.delete");
  if (process.env.DATA_STORE === "supabase") await cancelAllSubscriptions(() => admin, userId, (path, body) => razorpay("POST", path, body));
  const removed = await repo.deleteDocuments(userId, (await repo.listDocuments(userId)).map((d) => d.id));
  await Promise.all(removed.map((id) => files.remove(userId, id)));
  if (process.env.DATA_STORE === "supabase") await removeUserObjects(admin, userId);
  const { error } = await admin.auth.admin.deleteUser(userId);
  if (error) throw new RepoError("unavailable", "account.delete");
}

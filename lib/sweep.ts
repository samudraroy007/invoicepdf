import "server-only";
import { files } from "./files.ts";
import { integrations, ownerPerks } from "./integrations-db.ts";
import { revalidateAll } from "./revalidate.ts";
import { repo } from "./repo/index.ts";
import { RepoError } from "./repo/errors.ts";
import { expiryFrom } from "./retention.ts";

/** Days the owner's plan keeps documents now, or null on the local store, which has no plans. Mutable for tests only. */
export const sweepDeps = { days: async (owner: string): Promise<number | null> => (integrations.client ? (await ownerPerks(owner)).retentionDays : null) };

/**
 * Best-effort cleanup of PDFs whose records are already gone; never throws. The key comes from the owner and a
 * confirmed-deleted UUID only. A failure leaves an orphan and logs ids, time and category for later reconciliation.
 */
export async function removePdfs(owner: string, ids: string[]) {
  const results = await Promise.allSettled(ids.map(async (id) => files.remove(owner, id)));
  const at = new Date().toISOString();
  results.forEach((r, i) => {
    if (r.status === "fulfilled") return;
    const category = r.reason instanceof RepoError ? r.reason.code : "unknown"; // never the raw provider message
    console.error(`[delete] PDF cleanup failed: ${JSON.stringify({ documentId: ids[i], userId: owner, at, category })}; an orphaned PDF may remain`);
  });
}

/**
 * Retention: permanently deletes documents (row, invoice, line items, PDF) whose expiry has passed, owner by owner.
 * One uploaded before the owner moved to a plan that keeps documents longer gets that plan's period instead.
 * The delete re-checks the expiry, so a document extended after it was listed is kept. Returns how many were deleted.
 */
export async function sweepExpired(now = new Date(), limit = 200): Promise<number> {
  const before = now.toISOString();
  const byOwner = Map.groupBy(await repo.listExpired(before, limit), (d) => d.userId);
  let deleted = 0;
  for (const [owner, listed] of byOwner) {
    let days: number | null;
    try {
      days = await sweepDeps.days(owner);
    } catch {
      console.error("[retention] plan lookup failed; nothing of this owner deleted");
      continue; // never delete on a guess: the next run tries again
    }
    const docs: typeof listed = [];
    for (const d of listed) {
      const until = days === null ? before : expiryFrom(Date.parse(d.createdAt), days);
      if (Date.parse(until) > now.getTime()) await repo.extendDocuments(owner, [d.id], until);
      else docs.push(d);
    }
    if (!docs.length) continue;
    const removed = await repo.deleteDocuments(owner, docs.map((d) => d.id), before);
    try {
      // A duplicate flag that pointed at a removed copy clears, as with a manual delete.
      if (removed.length) await repo.updateDocuments(owner, (all) => revalidateAll(all, owner));
    } finally {
      await removePdfs(owner, removed);
    }
    deleted += removed.length;
    if (removed.length) console.info(`[retention] ${JSON.stringify({ event: "expired_deleted", userId: owner, count: removed.length })}`);
  }
  return deleted;
}

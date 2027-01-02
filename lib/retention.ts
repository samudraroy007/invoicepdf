// How long a document (its PDF and extracted data) is kept before it is permanently deleted, unless the owner of a paid plan extends
// it. Pure values only: safe for client components. The database default in
// supabase/migrations/20261205000000_document_retention.sql must match RETENTION_DAYS.

// RETENTION_DAYS is the free allowance and the database default; paid plans keep documents longer (Perks.retentionDays
// in lib/pricing.ts), applied by the server right after upload and on every "keep longer".
export const RETENTION_DAYS = 3;
const DAY_MS = 86_400_000;

/** The expiry for a document uploaded, or extended, at `now`: `days` later. Extending never stacks. */
export const expiryFrom = (now = Date.now(), days = RETENTION_DAYS) => new Date(now + days * DAY_MS).toISOString();

/** When a document is really deleted: its own expiry, or later if the owner's plan now keeps it longer (lib/sweep.ts applies the same rule). */
export const keptUntil = (d: { createdAt: string; expiresAt?: string }, days: number) => {
  const byPlan = expiryFrom(Date.parse(d.createdAt), days);
  return d.expiresAt && Date.parse(d.expiresAt) < Date.parse(byPlan) ? byPlan : d.expiresAt;
};

/** "6 days", "23 hours", "40 minutes" or "less than a minute" until `expiresAt`; "now" once it has passed. */
export function timeLeft(expiresAt: string, now = Date.now()) {
  const ms = Date.parse(expiresAt) - now;
  if (!(ms > 0)) return "now";
  const unit = (n: number, s: string) => `${n} ${s}${n === 1 ? "" : "s"}`;
  if (ms >= 2 * DAY_MS) return unit(Math.floor(ms / DAY_MS), "day");
  if (ms >= 3_600_000) return unit(Math.floor(ms / 3_600_000), "hour");
  if (ms >= 60_000) return unit(Math.floor(ms / 60_000), "minute");
  return "less than a minute";
}

/** Under a day left: the UI warns. */
export const expiresSoon = (expiresAt: string, now = Date.now()) => Date.parse(expiresAt) - now < DAY_MS;

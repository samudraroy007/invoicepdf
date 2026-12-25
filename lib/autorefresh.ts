// Polling schedule for components/bits.tsx AutoRefresh, kept free of React so it can be tested with fake timers.

/** Waits between refreshes: quick at first, then backing off while nothing changes. */
export const REFRESH_DELAYS = [2000, 5000, 10000, 15000];

type Doc = Pick<Document, "hidden" | "addEventListener" | "removeEventListener">;
export type RefreshState = { active: boolean; pending: boolean; key: string };

/** Calls `refresh` on the backoff schedule while active and the tab is visible. A new `key` (document statuses
 * changed) or a new active cycle starts over at 2s; a refresh still in flight (`pending`) is skipped, not doubled. */
export function autoRefresher(refresh: () => void, doc: Doc) {
  let s: RefreshState = { active: false, pending: false, key: "" };
  let step = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const plan = () => {
    clearTimeout(timer);
    timer = undefined;
    if (!s.active || doc.hidden) return;
    timer = setTimeout(() => {
      if (!s.pending) refresh();
      plan(); // keeps ticking even if no re-render follows, so the page can't go permanently stale
    }, REFRESH_DELAYS[Math.min(step++, REFRESH_DELAYS.length - 1)]);
  };
  const onVisibility = () => {
    step = 0; // back on the tab: catch up quickly; hidden: plan() just stops the timer
    plan();
  };
  doc.addEventListener("visibilitychange", onVisibility);
  return {
    set(next: RefreshState) {
      const restart = next.key !== s.key || next.active !== s.active;
      s = next;
      if (!restart) return; // only `pending` changed: keep the running timer
      step = 0;
      plan();
    },
    stop() {
      clearTimeout(timer);
      doc.removeEventListener("visibilitychange", onVisibility);
    },
  };
}

export function statusKey(docs: { status: string }[]): string {
  const n: Record<string, number> = {};
  for (const d of docs) n[d.status] = (n[d.status] ?? 0) + 1;
  return countsKey(n);
}

/** AutoRefresh `state` for a list: how many documents are in each status. Small however many documents there are. */
export function countsKey(n: Record<string, number>): string {
  return Object.keys(n).sort().map((k) => `${k}:${n[k]}`).join();
}

"use client";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useTransition } from "react";
import { autoRefresher } from "@/lib/autorefresh";
import type { DocStatus } from "@/lib/schema";

const STYLE: Record<DocStatus, [string, string]> = {
  on_hold: ["Check file", "bg-orange-soft text-orange"],
  queued: ["Queued", "bg-side text-muted"],
  processing: ["Processing", "bg-violet-soft text-violet"],
  needs_review: ["Needs review", "bg-orange-soft text-orange"],
  ready: ["Ready", "bg-green-soft text-green"],
  failed: ["Failed", "bg-red-soft text-red"],
};

export function StatusBadge({ status }: { status: DocStatus }) {
  const [label, cls] = STYLE[status];
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap ${cls}`}>
      <span className={`size-1.5 rounded-full bg-current ${status === "processing" ? "animate-pulse" : ""}`} />
      {label}
    </span>
  );
}

/** Re-fetches server data while documents are still processing: every 2s at first, backing off to 15s; `state`
 * (e.g. the documents' statuses) changing starts over at 2s. Paused while the tab is hidden. */
export function AutoRefresh({ active, state = "" }: { active: boolean; state?: string }) {
  const router = useRouter();
  const [pending, start] = useTransition(); // pending until the refreshed server data has rendered
  const ctl = useRef<ReturnType<typeof autoRefresher>>(null);
  useEffect(() => {
    const c = (ctl.current = autoRefresher(() => start(() => router.refresh()), document));
    return () => c.stop();
  }, [router]);
  useEffect(() => ctl.current?.set({ active, pending, key: state }), [active, pending, state, router]);
  return null;
}

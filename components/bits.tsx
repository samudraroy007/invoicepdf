"use client";
import { useRouter } from "next/navigation";
import { useEffect } from "react";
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

/** Re-fetches server data every 2s while documents are still processing. */
export function AutoRefresh({ active }: { active: boolean }) {
  const router = useRouter();
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => router.refresh(), 2000);
    return () => clearInterval(t);
  }, [active, router]);
  return null;
}

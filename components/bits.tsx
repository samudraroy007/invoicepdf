"use client";
import Link, { useLinkStatus } from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition, type ComponentProps } from "react";
import { useFormStatus } from "react-dom";
import { LoaderCircle } from "lucide-react";
import { autoRefresher } from "@/lib/autorefresh";
import type { DocStatus } from "@/lib/schema";

const STYLE: Record<DocStatus, [string, string]> = {
  on_hold: ["Check file", "bg-orange-soft text-orange"],
  queued: ["Queued", "bg-side text-muted"],
  processing: ["Processing", "bg-blue-soft text-blue"],
  needs_review: ["Needs review", "bg-orange-soft text-orange"],
  ready: ["Ready", "bg-green-soft text-green"],
  failed: ["Failed", "bg-red-soft text-red"],
};

export function StatusBadge({ status }: { status: DocStatus }) {
  const [label, cls] = STYLE[status];
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 text-xs font-medium whitespace-nowrap ${cls}`}>
      {status === "processing"
        ? <span className="relative h-3 w-2.5 overflow-hidden rounded-[2px] border border-current" aria-hidden><span className="fx-scan absolute inset-0" /></span>
        : <span className={`size-1.5 rounded-full bg-current ${status === "queued" ? "fx-bob" : ""}`} />}
      {label}
    </span>
  );
}

/** A <Link> that loads the whole page, data included, once the pointer, a finger or keyboard focus reaches it, so the click shows it at once.
 * For links in lists: loading every one of them ahead would be wasteful. */
export function HoverLink(props: ComponentProps<typeof Link>) {
  const [near, setNear] = useState(false);
  const reach = () => setNear(true);
  return <Link {...props} prefetch={near || null} onMouseEnter={reach} onTouchStart={reach} onFocus={reach} />;
}

/** Inside a <Link>: a small spinner from the click until the new page shows. For links that only change ?filters, which have no loading page. */
export function LinkBusy() {
  return useLinkStatus().pending ? <LoaderCircle className="ml-1 inline size-3.5 animate-spin text-accent" aria-hidden /> : null;
}

/** Submit button for a plain `<form action={serverAction}>`: spins and blocks a second click until the action finishes. */
export function SubmitButton({ label, busy, className }: { label: string; busy: string; className: string }) {
  const { pending } = useFormStatus();
  return (
    <button className={className} disabled={pending}>
      {pending && <LoaderCircle className="size-4 animate-spin" aria-hidden />} <span aria-live="polite">{pending ? busy : label}</span>
    </button>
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

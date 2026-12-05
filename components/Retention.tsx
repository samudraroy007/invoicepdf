"use client";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Clock, LoaderCircle } from "lucide-react";
import { expiresSoon, RETENTION_DAYS, timeLeft } from "@/lib/retention";

/** Asks the server to keep these documents a full retention period from now; null on success, else a message. */
export async function extendDocuments(ids: string[]): Promise<string | null> {
  try {
    const res = await fetch("/api/documents/extend", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ids }) });
    return res.ok ? null : "Couldn't extend. Try again.";
  } catch {
    return "Couldn't reach the server. Check your connection and try again.";
  }
}

/** "Deletes in 6 days", orange in the last day. The time is computed on render, so hydration may differ by a tick. */
export function DeletesIn({ expiresAt, prefix = "" }: { expiresAt?: string; prefix?: string }) {
  if (!expiresAt) return <>—</>;
  const left = timeLeft(expiresAt);
  return (
    <span suppressHydrationWarning className={expiresSoon(expiresAt) ? "font-medium text-orange" : undefined} title={new Date(expiresAt).toLocaleString()}>
      {left === "now" ? "Deleting now" : prefix + left}
    </span>
  );
}

/** The review page's notice: when this document is deleted, and a button to keep it longer. */
export function RetentionNotice({ id, expiresAt }: { id: string; expiresAt?: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!expiresAt) return null;
  const soon = expiresSoon(expiresAt);
  async function keep() {
    setBusy(true);
    setError(await extendDocuments([id]));
    setBusy(false);
    router.refresh();
  }
  return (
    <div className={`flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl p-3 text-sm ${soon ? "bg-orange-soft text-orange" : "bg-side text-muted"}`}>
      <Clock className="size-4 shrink-0" aria-hidden />
      <p className="min-w-0 flex-1">
        For your privacy, this document and its PDF are <strong>permanently deleted in <DeletesIn expiresAt={expiresAt} /></strong>{" "}
        <span suppressHydrationWarning>({new Date(expiresAt).toLocaleDateString("en-US", { dateStyle: "medium" })})</span>. Export what you need, or keep it longer.
      </p>
      {error && <span role="alert" className="text-red">{error}</span>}
      <button type="button" className="btn" onClick={keep} disabled={busy}>
        {busy && <LoaderCircle className="size-4 animate-spin" aria-hidden />} Keep {RETENTION_DAYS} more days
      </button>
    </div>
  );
}

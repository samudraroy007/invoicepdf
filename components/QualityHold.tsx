"use client";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { AlertTriangle, Play, Upload } from "lucide-react";
import { ConfirmDialog } from "./ConfirmDialog";

/** A file held before extraction because of quality warnings: continue anyway, or replace it with a better copy. */
export function QualityHold({ id, fileName, title, reasons }: { id: string; fileName: string; title: string; reasons: string[] }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [replacing, setReplacing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function send(request: () => Promise<Response>, onOk: () => void) {
    setBusy(true);
    setError(null);
    try {
      const res = await request();
      if (res.ok) onOk();
      else setError(res.status === 404 ? "This document no longer exists." : "That didn't work. Refresh the page and try again.");
    } catch {
      setError("Couldn't reach the server. Check your connection and try again.");
    } finally {
      setBusy(false);
      setReplacing(false);
    }
  }

  const proceed = () => send(() => fetch(`/api/documents/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "continue" }) }), () => router.refresh());
  const replace = () => send(() => fetch("/api/documents", { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ids: [id] }) }), () => { router.push("/app/upload"); router.refresh(); });

  return (
    <div className="card border-orange/40 p-5" role="alert">
      <h2 className="flex items-start gap-2 font-semibold text-orange"><AlertTriangle className="mt-0.5 size-5 shrink-0" aria-hidden /> Not extracted yet: check this file</h2>
      <p className="mt-2 text-sm">{title}</p>
      <ul className="mt-2 list-disc pl-5 text-sm text-muted">{reasons.map((r) => <li key={r}>{r}</li>)}</ul>
      <p className="mt-3 text-xs text-muted">These checks are automatic and can be wrong in either direction. Compare with the preview before deciding.</p>
      <div className="mt-4 flex flex-wrap gap-2">
        <button type="button" className="btn" disabled={busy} onClick={() => setReplacing(true)}><Upload className="size-4" aria-hidden /> Replace file</button>
        <button type="button" className="btn-primary" disabled={busy} onClick={proceed}><Play className="size-4" aria-hidden /> {busy ? "Working…" : "Continue anyway"}</button>
      </div>
      {error && <p className="mt-3 rounded-lg bg-red-soft px-3 py-2 text-sm text-red">{error}</p>}
      <ConfirmDialog open={replacing} title="Replace this file?" confirmLabel="Remove and upload another" danger busy={busy} onConfirm={replace} onCancel={() => setReplacing(false)}>
        <span className="font-medium text-ink">{fileName}</span> will be deleted, and you&apos;ll go to the upload page to add a better copy.
      </ConfirmDialog>
    </div>
  );
}

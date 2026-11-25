"use client";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { RotateCw, Trash2 } from "lucide-react";
import { ConfirmDialog } from "./ConfirmDialog";

/** Reprocess and Delete for one document, each behind a confirmation. */
export function DocumentActions({ id, fileName, hasData, processing, corrections = 0 }: { id: string; fileName: string; hasData: boolean; processing: boolean; corrections?: number }) {
  const router = useRouter();
  const [asking, setAsking] = useState<"reprocess" | "delete" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run(request: () => Promise<Response>, onOk: () => void, failure: string) {
    setBusy(true);
    setError(null);
    try {
      const res = await request();
      if (res.ok) onOk();
      else setError(res.status === 404 ? "This document no longer exists." : failure);
    } catch {
      setError("Couldn't reach the server. Check your connection and try again.");
    } finally {
      setBusy(false);
      setAsking(null);
    }
  }

  const reprocess = () =>
    run(
      () => fetch(`/api/documents/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "reprocess", discardCorrections: true }) }), // the dialog warned about them
      () => router.refresh(),
      "This document is already being processed. Wait for it to finish.",
    );
  const remove = () =>
    run(
      () => fetch("/api/documents", { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ids: [id] }) }),
      () => { router.push("/app/documents"); router.refresh(); },
      "Delete failed. Try again.",
    );

  return (
    <div className="flex flex-col items-end gap-2">
      <div className="flex flex-wrap gap-2">
        {!processing && <button type="button" className="btn" onClick={() => setAsking("reprocess")}><RotateCw className="size-4" aria-hidden /> Reprocess</button>}
        <button type="button" className="btn text-red" onClick={() => setAsking("delete")}><Trash2 className="size-4" aria-hidden /> Delete</button>
      </div>
      {error && <p role="alert" className="rounded-lg bg-red-soft px-3 py-1.5 text-sm text-red">{error}</p>}

      <ConfirmDialog open={asking === "reprocess"} title="Reprocess this invoice?" confirmLabel="Reprocess" busy={busy} onConfirm={reprocess} onCancel={() => setAsking(null)}>
        Extraction will run again on the original PDF.
        {corrections > 0
          ? <strong className="block pt-2 text-ink">You&apos;ve saved {corrections === 1 ? "1 correction" : `${corrections} corrections`} to this invoice. {corrections === 1 ? "It" : "They"} will be replaced by the new results.</strong>
          : hasData && " The extracted values will be replaced by the new results."}
        {hasData && " Unsaved changes on this page will be lost."}
      </ConfirmDialog>
      <ConfirmDialog open={asking === "delete"} title="Delete this document?" confirmLabel="Delete document" danger busy={busy} onConfirm={remove} onCancel={() => setAsking(null)}>
        <span className="font-medium text-ink">{fileName}</span>, its extracted data and any corrections will be permanently deleted. This can&apos;t be undone. Files you already exported are not affected.
      </ConfirmDialog>
    </div>
  );
}

"use client";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { RotateCw } from "lucide-react";

export function ReprocessButton({ id }: { id: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  return (
    <button
      className="btn"
      disabled={busy}
      onClick={async () => {
        if (!confirm("Re-run extraction? Any manual corrections on this document will be replaced.")) return;
        setBusy(true);
        const res = await fetch(`/api/documents/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "reprocess" }) }).catch(() => null);
        setBusy(false);
        if (!res?.ok) alert(res ? "This document is already processing or no longer exists." : "Couldn't reach the server. Try again.");
        router.refresh();
      }}
    >
      <RotateCw className={`size-4 ${busy ? "animate-spin" : ""}`} /> Reprocess
    </button>
  );
}

"use client";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Download, LoaderCircle } from "lucide-react";

/**
 * Downloads /api/export, then refreshes server data so export history and activity update.
 * Errors are shown inline instead of navigating to the plain-text error response.
 */
export function ExportButton({ format, ids, primary = false, disabled = false, label, title }: { format: "xlsx" | "csv"; ids?: string[]; primary?: boolean; disabled?: boolean; label?: string; title?: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/export?format=${format}${ids ? `&ids=${ids.join(",")}` : ""}`);
      if (!res.ok) throw new Error((await res.text()) || "Export failed");
      const name = res.headers.get("content-disposition")?.match(/filename="([^"]+)"/)?.[1] ?? `invoices.${format}`;
      const url = URL.createObjectURL(await res.blob());
      const a = Object.assign(document.createElement("a"), { href: url, download: name });
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      router.refresh();
    } catch (e) {
      setError(e instanceof TypeError ? "Export failed. Check your connection and try again." : (e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <span className="relative inline-flex">
      <button type="button" className={primary ? "btn-primary" : "btn"} disabled={disabled || busy} onClick={run} title={title}>
        {busy ? <LoaderCircle className="size-4 animate-spin" aria-hidden /> : <Download className="size-4" aria-hidden />} {label ?? (format === "xlsx" ? "Excel" : "CSV")}
      </button>
      {error && <span role="alert" className="absolute top-full right-0 z-10 mt-1 w-64 rounded-lg bg-red-soft px-3 py-2 text-xs text-red shadow-sm">{error}</span>}
    </span>
  );
}

"use client";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { Download, Info, LoaderCircle } from "lucide-react";
import { VERIFY_REMINDER } from "@/lib/quality-messages";
import type { ExportCheck } from "@/lib/review";
import type { ExportFormat } from "@/lib/schema";
import { ConfirmDialog } from "./ConfirmDialog";

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * Downloads /api/export, then refreshes server data so export history and activity update.
 * When `check` reports unresolved errors, the user confirms first; nothing is hidden or blocked.
 * Errors are shown inline instead of navigating to the plain-text error response.
 */
export const FORMAT_NAME: Record<ExportFormat, string> = { xlsx: "Excel", csv: "CSV", tally: "Tally", zoho: "Zoho Books", quickbooks: "QuickBooks", xero: "Xero", template: "Template" };

export function ExportButton({ format, ids, template, file, primary = false, disabled = false, label, title, check }: {
  format: ExportFormat; ids?: string[]; template?: string; file?: "csv" | "xlsx"; primary?: boolean; disabled?: boolean; label?: string; title?: string; check?: ExportCheck;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const running = useRef(false); // blocks a second click landing before the disabled state renders
  const name = FORMAT_NAME[format];

  async function run() {
    setAsking(false);
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError(null);
    try {
      const q = new URLSearchParams({ format, ...(template && { template }), ...(file && { file }), ...(ids && { ids: ids.join(",") }) });
      const res = await fetch(`/api/export?${q}`);
      if (!res.ok) throw new Error((await res.text()) || "Export failed");
      const name = res.headers.get("content-disposition")?.match(/filename="([^"]+)"/)?.[1] ?? "invoices";
      const url = URL.createObjectURL(await res.blob());
      const a = Object.assign(document.createElement("a"), { href: url, download: name });
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      router.refresh();
    } catch (e) {
      setError(e instanceof TypeError ? "Export failed. Check your connection and try again." : (e as Error).message);
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  return (
    <span className="relative inline-flex">
      <button type="button" className={primary ? "btn-primary" : "btn"} disabled={disabled || busy} aria-busy={busy} onClick={() => (check?.critical ? setAsking(true) : run())} title={title}>
        {busy ? <LoaderCircle className="size-4 animate-spin" aria-hidden /> : <Download className="size-4" aria-hidden />} {busy ? `Preparing ${name}...` : label ?? name}
      </button>
      {error && <span role="alert" className="absolute top-full right-0 z-10 mt-1 w-64 rounded-lg bg-red-soft px-3 py-2 text-xs text-red shadow-sm">{error}</span>}
      {check && (
        <ConfirmDialog open={asking} title="Export with unresolved problems?" confirmLabel="Export anyway" onConfirm={run} onCancel={() => setAsking(false)}>
          <span className="block">
            {check.count === 1 ? "This invoice has" : `${plural(check.critical, "invoice has", "invoices have")}`} unresolved errors, such as totals that don&apos;t add up or a missing total.
            {check.unreviewed > 0 && ` ${check.count === 1 ? "It hasn't" : `${plural(check.unreviewed, "invoice hasn't", "invoices haven't")}`} been marked reviewed.`}
          </span>
          <span className="mt-2 block">The file marks these rows in its Status, Reviewed and Open Issues columns{format === "xlsx" ? ", and lists every problem on the Extraction Issues sheet" : ""}.</span>
          <span className="mt-2 block font-medium text-ink">{VERIFY_REMINDER}</span>
        </ConfirmDialog>
      )}
    </span>
  );
}

/** Short note shown next to export actions. */
export function ExportReminder({ check, className = "" }: { check?: ExportCheck; className?: string }) {
  const parts = check ? [check.critical && plural(check.critical, "invoice has unresolved errors", "invoices have unresolved errors"), check.unreviewed && `${plural(check.unreviewed, "invoice", "invoices")} not yet reviewed`].filter(Boolean) : [];
  return (
    <p className={`flex items-start gap-1.5 text-xs text-muted ${className}`}>
      <Info className="mt-0.5 size-3.5 shrink-0" aria-hidden />
      <span>{parts.length > 0 && <span className="text-orange">{parts.join(" · ")}. </span>}{VERIFY_REMINDER}</span>
    </p>
  );
}

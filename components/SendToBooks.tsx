"use client";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { LoaderCircle, Send } from "lucide-react";
import type { Doc } from "@/lib/schema";
import { ConfirmDialog } from "./ConfirmDialog";

/** Connected books: Xero/QuickBooks through the server; "tally" is TallyPrime on this computer. */
export type Books = { id: "xero" | "quickbooks" | "tally"; label: string };
const BATCH = 5; // MAX_SEND in lib/accounting.ts
const TALLY = "http://localhost:9000"; // TallyPrime's own default port

/** Sends reviewed invoices straight into accounting software, after a confirmation, and says what happened to each. */
export function SendToBooks({ books, docs }: { books: Books[]; docs: Doc[] }) {
  const router = useRouter();
  const [pick, setPick] = useState(books[0].id);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<{ done: string; problems: string[] } | null>(null);
  const target = books.find((b) => b.id === pick) ?? books[0];
  const ready = docs.filter((d) => d.invoice && d.status === "ready");
  const skipped = docs.length - ready.length;
  const n = `${ready.length} invoice${ready.length === 1 ? "" : "s"}`;

  async function toTally() {
    const res = await fetch(`/api/export?${new URLSearchParams({ format: "tally", ids: ready.map((d) => d.id).join(",") })}`);
    if (!res.ok) return setReport({ done: "", problems: [(await res.text()) || "The Tally file couldn't be made."] });
    try {
      // Tally answers without CORS headers, so the browser can deliver the file but never read Tally's reply.
      await fetch(TALLY, { method: "POST", mode: "no-cors", body: await res.text() });
      setReport({ done: `Handed ${n} to Tally. Open the Day Book in Tally to check they arrived: Tally doesn't tell us.`, problems: [] });
    } catch {
      setReport({ done: "", problems: ["Couldn't reach Tally on this computer. Open TallyPrime with a company loaded, turn on its HTTP server on port 9000 (F1 > Settings > Connectivity), and allow this site to use the local network if the browser asks."] });
    }
  }

  async function toCloud() {
    let sent = 0, already = 0;
    const problems: string[] = [];
    const name = (id: string) => { const i = ready.find((d) => d.id === id)?.invoice; return `${i?.supplierName ?? "Invoice"} ${i?.invoiceNumber ?? ""}`.trim(); };
    for (let i = 0; i < ready.length; i += BATCH) {
      const res = await fetch("/api/accounting/send", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ provider: target.id, ids: ready.slice(i, i + BATCH).map((d) => d.id) }) });
      const body = await res.json().catch(() => null) as { error?: string; results?: { id: string; status: string; message?: string }[] } | null;
      if (!res.ok || !body?.results) { problems.push(body?.error ?? "The rest couldn't be sent. Try again: nothing is entered twice."); break; }
      for (const r of body.results) {
        if (r.status === "sent") sent++;
        else if (r.status === "already") already++;
        else problems.push(`${name(r.id)}: ${r.message}`);
      }
    }
    setReport({ done: [sent && `${sent} sent to ${target.label}.`, already && `${already} already there.`].filter(Boolean).join(" "), problems });
  }

  async function run() {
    setAsking(false);
    setBusy(true);
    setReport(null);
    try { await (target.id === "tally" ? toTally() : toCloud()); } catch { setReport({ done: "", problems: ["Couldn't reach the server. Check your connection and try again."] }); }
    finally { setBusy(false); router.refresh(); }
  }

  return (
    <span className="relative inline-flex gap-1">
      {books.length > 1 && (
        <select className="input w-auto" value={target.id} onChange={(e) => setPick(e.target.value as Books["id"])} aria-label="Accounting software to send to">
          {books.map((b) => <option key={b.id} value={b.id}>{b.label}</option>)}
        </select>
      )}
      <button type="button" className="btn" disabled={!ready.length || busy} aria-busy={busy} onClick={() => setAsking(true)} title={ready.length ? undefined : "Select invoices you have marked reviewed"}>
        {busy ? <LoaderCircle className="size-4 animate-spin" aria-hidden /> : <Send className="size-4" aria-hidden />} {books.length > 1 ? "Send" : `Send to ${target.label}`}
      </button>
      {report && (
        <span role="status" className="absolute top-full right-0 z-10 mt-1 max-h-64 w-80 max-w-[calc(100vw-2rem)] space-y-1 overflow-y-auto rounded-lg border border-line bg-panel px-3 py-2 text-xs shadow-sm">
          {report.done && <span className="block">{report.done}</span>}
          {report.problems.map((p) => <span key={p} className="block text-red">{p}</span>)}
          <button type="button" className="text-violet hover:underline" onClick={() => setReport(null)}>Close</button>
        </span>
      )}
      <ConfirmDialog open={asking} title={`Send ${n} to ${target.label}?`} confirmLabel="Send" onConfirm={run} onCancel={() => setAsking(false)}>
        {target.id === "xero" ? "Each one becomes a draft bill. Check the tax and approve it in Xero."
          : target.id === "quickbooks" ? "Each one becomes a bill in your books straight away: QuickBooks has no drafts."
          : "Each one becomes a purchase voucher in the company open in Tally. Tally can't tell us what it already has, so sending an invoice twice enters it twice."}
        {skipped > 0 && <span className="mt-2 block text-orange">{skipped} selected {skipped === 1 ? "document isn't" : "documents aren't"} marked reviewed and will be left out.</span>}
      </ConfirmDialog>
    </span>
  );
}

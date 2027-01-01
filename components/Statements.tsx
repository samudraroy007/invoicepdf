"use client";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { CloudUpload, Download, LoaderCircle, Plus, RotateCw, Trash2, X } from "lucide-react";
import { money, shortDate } from "@/lib/format";
import type { Doc, Issue } from "@/lib/schema";
import { statementTotals, type Statement, type Transaction } from "@/lib/statement";
import { SUPABASE_URL } from "@/lib/supabase/config";
import { sendDirect, xhrTransport } from "@/lib/upload-direct";
import { HoverLink, StatusBadge } from "./bits";
import { FileJourney } from "./FileJourney";

async function call(url: string, method: string, body?: unknown | FormData): Promise<string | null> {
  try {
    const res = await fetch(url, body instanceof FormData ? { method, body } : { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return res.ok ? null : ((await res.json().catch(() => null))?.error ?? "That didn't work. Try again.");
  } catch {
    return "Couldn't reach the server. Check your connection and try again.";
  }
}

function download(format: "xlsx" | "csv", ids: string[]) {
  const a = Object.assign(document.createElement("a"), { href: `/api/statements/export?format=${format}&ids=${ids.join(",")}` });
  a.click();
}

/** directKey: the public Supabase key when PDFs go straight to Storage; unset = the multipart API. */
export function StatementUpload({ directKey }: { directKey?: string }) {
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const [sending, setSending] = useState<{ name: string; pct?: number } | null>(null);
  const busy = sending !== null;
  const [error, setError] = useState<string | null>(null);
  async function upload(files: FileList | null) {
    if (!files?.length) return;
    const name = files.length === 1 ? files[0].name : `${files.length} files`;
    setSending({ name });
    setError(null);
    try {
      let results: { fileName?: string; error?: string }[];
      if (directKey) {
        const list = [...files];
        const finish = (intentId: string) => fetch("/api/statements", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ intentId }) });
        const got = await sendDirect(list, { url: SUPABASE_URL, key: directKey }, (pct) => setSending({ name, pct }), { current: null }, { current: false }, xhrTransport, finish);
        results = got.map((r, i) => ({ ...r, fileName: list[i].name }));
      } else {
        const form = new FormData();
        for (const f of files) form.append("files", f);
        const json = await (await fetch("/api/statements", { method: "POST", body: form })).json().catch(() => null);
        if (json?.error) setError(json.error);
        results = json?.results ?? [];
      }
      const bad = results.filter((r) => r.error).map((r) => `${r.fileName}: ${r.error}`);
      if (bad.length) setError(bad.join(" · "));
    } catch {
      setError("Couldn't reach the server. Check your connection and try again.");
    }
    setSending(null);
    if (input.current) input.current.value = "";
    router.refresh();
  }
  return (
    <div className="card flex flex-wrap items-center gap-3 p-4">
      <CloudUpload className="size-5 text-accent" aria-hidden />
      <p className="min-w-0 flex-1 text-sm text-muted">Upload bank statement PDFs. Every running balance is checked, so a misread number is flagged, not hidden.</p>
      <input ref={input} type="file" accept="application/pdf" multiple className="sr-only" id="statement-files" onChange={(e) => upload(e.target.files)} />
      <label htmlFor="statement-files" className={`btn-primary cursor-pointer ${busy ? "pointer-events-none opacity-60" : ""}`}>
        {busy ? <LoaderCircle className="size-4 animate-spin" aria-hidden /> : <Plus className="size-4" aria-hidden />} {busy ? "Uploading…" : "Upload statements"}
      </label>
      {sending && <div className="w-full border-t border-line pt-4" role="status"><FileJourney name={sending.name} stage={sending.pct === 100 ? "check" : "upload"} pct={sending.pct} /></div>}
      {error && <p role="alert" className="w-full rounded-lg bg-red-soft px-3 py-2 text-sm text-red">{error}</p>}
    </div>
  );
}

export function StatementsTable({ docs }: { docs: Doc[] }) {
  const router = useRouter();
  const [sel, setSel] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const ready = docs.filter((d) => sel.includes(d.id) && d.statement).map((d) => d.id);
  async function remove() {
    if (!confirm(`Permanently delete ${sel.length} statement${sel.length === 1 ? "" : "s"} and their PDFs?`)) return;
    setError(await call("/api/statements", "DELETE", { ids: sel }));
    setSel([]);
    router.refresh();
  }
  return (
    <div className="card">
      <div className="flex flex-wrap items-center gap-2 border-b border-line p-3">
        <span className="px-1 text-sm text-muted">{sel.length ? `${sel.length} selected` : "Select statements to export"}</span>
        <div className="ml-auto flex gap-2">
          <button className="btn" disabled={!ready.length} onClick={() => download("xlsx", ready)}><Download className="size-4" aria-hidden /> Excel</button>
          <button className="btn" disabled={!ready.length} onClick={() => download("csv", ready)}><Download className="size-4" aria-hidden /> CSV</button>
          <button className="btn text-red" disabled={!sel.length} onClick={remove}><Trash2 className="size-4" aria-hidden /> Delete</button>
        </div>
      </div>
      {error && <p role="alert" className="border-b border-line bg-red-soft px-4 py-2 text-sm text-red">{error}</p>}
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-left text-xs text-muted">
            <tr className="border-b border-line">
              <th className="w-10 px-4 py-2.5"><input type="checkbox" aria-label="Select all" className="accent-accent" checked={docs.length > 0 && sel.length === docs.length} onChange={() => setSel(sel.length === docs.length ? [] : docs.map((d) => d.id))} /></th>
              <th className="px-3 py-2.5 font-medium">Bank</th>
              <th className="px-3 py-2.5 font-medium">Period</th>
              <th className="px-3 py-2.5 font-medium">Transactions</th>
              <th className="px-3 py-2.5 font-medium">Status</th>
              <th className="px-3 py-2.5 font-medium">Issues</th>
              <th className="px-4 py-2.5 text-right font-medium">Closing balance</th>
            </tr>
          </thead>
          <tbody>
            {docs.map((d) => (
              <tr key={d.id} className="border-b border-line last:border-0 hover:bg-side">
                <td className="px-4 py-3"><input type="checkbox" aria-label={`Select ${d.fileName}`} className="accent-accent" checked={sel.includes(d.id)} onChange={() => setSel((s) => (s.includes(d.id) ? s.filter((x) => x !== d.id) : [...s, d.id]))} /></td>
                <td className="min-w-40 px-3 py-3 font-medium">
                  <HoverLink href={`/app/statements/${d.id}`} className="hover:text-accent">{d.statement?.bankName ?? (d.status === "failed" ? "Reading failed" : d.statement ? "Bank statement" : "Reading…")}</HoverLink>
                  <div className="max-w-56 truncate text-xs font-normal text-muted">{d.fileName}</div>
                  {d.error && <div className="max-w-xs truncate text-xs font-normal text-red" title={d.error}>{d.error}</div>}
                </td>
                <td className="px-3 py-3 whitespace-nowrap">{d.statement ? `${shortDate(d.statement.periodStart)} – ${shortDate(d.statement.periodEnd)}` : "—"}</td>
                <td className="px-3 py-3">{d.statement?.transactions.length ?? "—"}</td>
                <td className="px-3 py-3"><StatusBadge status={d.status} /></td>
                <td className="px-3 py-3 text-muted">{d.statement ? d.issues.length || "None" : "—"}</td>
                <td className="px-4 py-3 text-right whitespace-nowrap tabular-nums">{money(d.statement?.closingBalance, d.statement?.currency)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

const numOrNull = (v: string) => (v.trim() === "" || Number.isNaN(Number(v)) ? null : Number(v));
const TX_COLS: [keyof Transaction, string, "text" | "number"][] = [
  ["date", "Date", "text"], ["description", "Description", "text"], ["reference", "Reference", "text"],
  ["debit", "Debit", "number"], ["credit", "Credit", "number"], ["balance", "Balance", "number"],
];
const HEAD: [keyof Statement, string, "text" | "number"][] = [
  ["bankName", "Bank", "text"], ["accountHolder", "Account holder", "text"], ["accountNumberLast4", "Account (last 4)", "text"], ["currency", "Currency", "text"],
  ["periodStart", "Period start", "text"], ["periodEnd", "Period end", "text"], ["openingBalance", "Opening balance", "number"], ["closingBalance", "Closing balance", "number"],
];

/** Review screen: every value editable; flagged cells are outlined; saving re-runs the balance checks on the server. */
export function StatementEditor({ doc }: { doc: Doc }) {
  const router = useRouter();
  const [s, setS] = useState<Statement>(doc.statement!);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const flagged = new Map<string, Issue>(doc.issues.map((i) => [i.field, i]));
  const totals = statementTotals(s);
  const setTx = (i: number, k: keyof Transaction, v: string, kind: string) =>
    setS((p) => ({ ...p, transactions: p.transactions.map((t, j) => (j === i ? { ...t, [k]: kind === "number" ? numOrNull(v) : v || null } : t)) }));
  async function save(reviewed: boolean) {
    setBusy(true);
    setError(await call(`/api/statements/${doc.id}`, "PATCH", { statement: s, reviewed }));
    setBusy(false);
    router.refresh();
  }
  async function reprocess() {
    if (!confirm("Read this statement again? Your corrections will be replaced.")) return;
    setBusy(true);
    setError(await call(`/api/statements/${doc.id}`, "PATCH", { action: "reprocess" }));
    setBusy(false);
    router.refresh();
  }
  const cell = (field: string) => (flagged.has(field) ? "ring-1 ring-red" : "");
  return (
    <div className="space-y-5">
      {doc.issues.length > 0 && (
        <ul className="space-y-1 rounded-xl bg-orange-soft p-4 text-sm text-orange">
          {doc.issues.map((i, k) => <li key={k}>{i.message}{i.page ? ` (page ${i.page})` : ""}</li>)}
        </ul>
      )}
      <section className="card grid gap-3 p-4 sm:grid-cols-2 lg:grid-cols-4">
        {HEAD.map(([k, label, kind]) => (
          <label key={k} className="text-sm"><span className="mb-1 block text-muted">{label}</span>
            <input className={`input ${cell(k)}`} type={kind === "number" ? "number" : "text"} step="any" value={(s[k] as string | number | null) ?? ""}
              onChange={(e) => setS((p) => ({ ...p, [k]: kind === "number" ? numOrNull(e.target.value) : e.target.value || null }))} />
          </label>
        ))}
      </section>
      <section className="card">
        <div className="flex flex-wrap items-center gap-3 border-b border-line p-3 text-sm">
          <span className="font-semibold">{s.transactions.length} transactions</span>
          <span className="text-muted">In {money(totals.credits, s.currency)} · Out {money(totals.debits, s.currency)}</span>
          <button type="button" className="btn ml-auto" onClick={() => setS((p) => ({ ...p, transactions: [...p.transactions, { date: null, description: null, reference: null, debit: null, credit: null, balance: null, sourcePage: null }] }))}><Plus className="size-4" aria-hidden /> Add row</button>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-left text-xs text-muted"><tr className="border-b border-line">{TX_COLS.map(([, l]) => <th key={l} className="px-2 py-2 font-medium">{l}</th>)}<th className="px-2 py-2 font-medium">Pg</th><th /></tr></thead>
            <tbody>
              {s.transactions.map((t, i) => (
                <tr key={i} className="border-b border-line last:border-0">
                  {TX_COLS.map(([k, l, kind]) => (
                    <td key={k} className="px-1 py-1">
                      <input aria-label={`Row ${i + 1} ${l}`} className={`input min-w-24 py-1 ${kind === "number" ? "text-right tabular-nums" : ""} ${k === "description" ? "min-w-64" : ""} ${cell(`transactions.${i}.${k}`)}`}
                        type={kind === "number" ? "number" : "text"} step="any" value={(t[k] as string | number | null) ?? ""} onChange={(e) => setTx(i, k, e.target.value, kind)} />
                    </td>
                  ))}
                  <td className="px-2 text-xs text-muted">{t.sourcePage ?? ""}</td>
                  <td className="px-1"><button type="button" className="grid size-8 place-items-center rounded-lg text-muted hover:bg-side hover:text-red" aria-label={`Remove row ${i + 1}`} onClick={() => setS((p) => ({ ...p, transactions: p.transactions.filter((_, j) => j !== i) }))}><X className="size-4" aria-hidden /></button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      {error && <p role="alert" className="rounded-lg bg-red-soft px-3 py-2 text-sm text-red">{error}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" className="btn" onClick={reprocess} disabled={busy}><RotateCw className="size-4" aria-hidden /> Read again</button>
        <button type="button" className="btn" onClick={() => download("xlsx", [doc.id])} disabled={busy}><Download className="size-4" aria-hidden /> Excel</button>
        <button type="button" className="btn" onClick={() => save(false)} disabled={busy}>Save</button>
        <button type="button" className="btn-primary" onClick={() => save(true)} disabled={busy}>{busy && <LoaderCircle className="size-4 animate-spin" aria-hidden />} Save and mark reviewed</button>
      </div>
    </div>
  );
}

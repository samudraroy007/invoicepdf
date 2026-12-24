"use client";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { BookMarked } from "lucide-react";

/** The account/ledger remembered for this invoice's supplier, used by every accounting export and direct send. */
export function SupplierAccount({ supplier, account, known }: { supplier: string; account: string | null; known: string[] }) {
  const router = useRouter();
  const [value, setValue] = useState(account ?? "");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    const res = await fetch("/api/suppliers", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ supplier, account: value }) }).catch(() => null);
    setMessage(res?.ok ? { ok: true, text: value.trim() ? "Saved for every invoice from this supplier." : "Forgotten." } : { ok: false, text: (await res?.json().catch(() => null))?.error ?? "Couldn't save. Try again." });
    setBusy(false);
    if (res?.ok) router.refresh();
  }
  return (
    <form onSubmit={save} className="card p-4">
      <label htmlFor="supplier-account" className="flex items-center gap-2 text-sm font-semibold"><BookMarked className="size-4 text-muted" aria-hidden /> Account / ledger for {supplier}</label>
      <p id="supplier-account-help" className="mt-1 text-xs text-muted">Remembered for every invoice from this supplier and used in your accounting exports. Type it exactly as in your books: the code in Xero, the name in QuickBooks, Zoho Books or Tally.</p>
      <div className="mt-3 flex gap-2">
        <input id="supplier-account" aria-describedby="supplier-account-help" className="input" list="known-accounts" value={value} maxLength={200} placeholder="e.g. 429 or Office Expenses" onChange={(e) => { setValue(e.target.value); setMessage(null); }} />
        <datalist id="known-accounts">{known.map((k) => <option key={k} value={k} />)}</datalist>
        <button className="btn shrink-0" disabled={busy || value.trim() === (account ?? "")}>{busy ? "Saving…" : "Remember"}</button>
      </div>
      {message && <p role={message.ok ? "status" : "alert"} className={`mt-2 text-xs ${message.ok ? "text-green" : "text-red"}`}>{message.text}</p>}
    </form>
  );
}

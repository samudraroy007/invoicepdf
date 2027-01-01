"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { money, shortDate } from "@/lib/format";
import type { Client, Doc } from "@/lib/schema";
import { Dropzone } from "./Dropzone";
import { FileJourney, intoView, ReadingScene, stageOf } from "./FileJourney";
import { isFinal, mergeDocs, pollDelay, type Uploaded } from "@/lib/upload";
import { exportCheck } from "@/lib/review";
import { ExportButton, ExportReminder } from "./ExportButton";

type Row = { supplier: string | null; number: string | null; date: string | null; description: string | null; qty: number | null; price: number | null; total: number | null; currency: string | null };

// Synthetic example rows, shown until the user uploads something.
const SAMPLE: Row[] = [
  ["Northwind Office Supply", "INV-2026-0142", "2026-10-14", "Copy paper A4 (box)", 10, 42.5, 425],
  ["Northwind Office Supply", "INV-2026-0142", "2026-10-14", "Toner cartridge TN-760", 3, 89, 267],
  ["Northwind Office Supply", "INV-2026-0142", "2026-10-14", "Desk organizer", 4, 12.25, 49],
  ["Bluebird Logistics", "BL-88213", "2026-10-18", "Pallet freight, Austin → Dallas", 2, 310, 620],
  ["Bluebird Logistics", "BL-88213", "2026-10-18", "Liftgate delivery", 1, 75, 75],
  ["Greenleaf Cleaning Co.", "GC-1007", "2026-10-21", "Office cleaning, October", 1, 860, 860],
  ["Greenleaf Cleaning Co.", "GC-1007", "2026-10-21", "Window washing", 1, 140, 140],
  ["Pixel & Pine Studio", "PP-2026-31", "2026-10-25", "Logo refresh (hours)", 12, 95, 1140],
  ["Pixel & Pine Studio", "PP-2026-31", "2026-10-25", "Stock photo license", 2, 49, 98],
  ["Summit Coffee Roasters", "SCR-4471", "2026-10-30", "Espresso beans 5 lb", 6, 64.5, 387],
].map(([supplier, number, date, description, qty, price, total]) => ({ supplier, number, date, description, qty, price, total, currency: "USD" }) as Row);

const toRows = (docs: Doc[]): Row[] =>
  docs.flatMap(({ invoice: i }) => {
    if (!i) return [];
    const base = { supplier: i.supplierName, number: i.invoiceNumber, date: i.invoiceDate, currency: i.currency };
    return i.lineItems.length
      ? i.lineItems.map((l) => ({ ...base, description: l.description, qty: l.quantity, price: l.unitPrice, total: l.lineTotal }))
      : [{ ...base, description: "(no line items)", qty: null, price: null, total: i.total }];
  });

export function UploadFlow({ maxMb, maxFiles, uploaded, directKey, clients }: { maxMb: number; maxFiles: number; uploaded: Uploaded[]; directKey?: string; clients?: Client[] }) {
  const [client, setClient] = useState("");
  const [fileError, setFileError] = useState<string | null>(null);
  /** Files new uploads under the chosen client folder; the upload itself has already succeeded either way. */
  const file = (next: string[]) => client && next.length && fetch("/api/documents/client", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ids: next, clientId: client }) })
    .then((r) => setFileError(r.ok ? null : "Uploaded, but couldn't file them under the client. Move them from the Documents page."))
    .catch(() => setFileError("Uploaded, but couldn't file them under the client. Move them from the Documents page."));
  const [ids, setIds] = useState<string[]>([]);
  const [docs, setDocs] = useState<Doc[]>([]);
  const [queued, setQueued] = useState(false);
  const finished = docs.filter(isFinal).length;
  const working = finished < ids.length;

  useEffect(() => {
    if (!working) return;
    let left = ids;
    let timer: ReturnType<typeof setTimeout>;
    let stopped = false;
    const poll = async () => {
      const gone: string[] = []; // deleted meanwhile
      // A failed check (offline, 429) says nothing about the file, so it stays in `left` and is asked about again.
      const got: (Doc | null)[] = await Promise.all(left.map((id) => fetch(`/api/documents/${id}`).then((r) => (r.status === 404 && gone.push(id), r.ok ? r.json() : null)).catch(() => null)));
      if (stopped) return;
      const fresh = got.filter((d) => d !== null);
      setDocs((prev) => mergeDocs(ids, prev, fresh));
      if (gone.length) setIds((prev) => prev.filter((id) => !gone.includes(id)));
      left = left.filter((id) => !gone.includes(id) && !fresh.some((d) => d.id === id && isFinal(d)));
      if (left.length) timer = setTimeout(poll, pollDelay(left.length));
    };
    poll();
    return () => { stopped = true; clearTimeout(timer); };
  }, [working, ids]);

  const done = ids.length > 0 && !working;
  const router = useRouter();
  useEffect(() => { if (done) router.refresh(); }, [done, router]); // the menu's pages were loaded while these files were still being read
  const example = !queued && ids.length === 0; // only until the user picks files
  const failed = docs.filter((d) => d.status === "failed");
  const rows = done ? toRows(docs) : SAMPLE;
  const extracted = docs.filter((d) => d.invoice).map((d) => d.id);

  return (
    <div className="space-y-0">
      {clients && clients.length > 0 && (
        <label className="mb-3 flex flex-wrap items-center gap-2 text-sm">
          <span className="font-medium">Client folder</span>
          <select className="input w-auto" value={client} onChange={(e) => setClient(e.target.value)}>
            <option value="">None</option>
            {clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </label>
      )}
      {fileError && <p role="alert" className="mb-3 rounded-lg bg-orange-soft px-3 py-2 text-sm text-orange">{fileError}</p>}
      <Dropzone maxMb={maxMb} maxFiles={maxFiles} uploaded={uploaded} directKey={directKey} onQueue={setQueued} onUploaded={(next) => (file(next), setIds((prev) => [...prev, ...next]))} />

      {/* connector between the two boxes */}
      <div className="flex flex-col items-center py-4" aria-live="polite">
        {(example || ids.length > 0) && <div className={`h-6 w-px ${working ? "flow-line" : "bg-line"}`} />}
        {working ? (
          <div ref={intoView} className="card my-2 w-full max-w-2xl space-y-5 p-5 shadow-sm">
            <ReadingScene />
            <p className="text-center text-sm font-medium">Turning your files into rows<span className="font-normal text-muted tabular-nums"> · {finished} of {ids.length} done</span></p>
            <ul className="max-h-96 space-y-5 overflow-y-auto">
              {ids.map((id, i) => {
                const d = docs.find((x) => x.id === id);
                return <li key={id}><FileJourney name={d?.fileName ?? `File ${i + 1}`} stage={stageOf(d?.status)} /></li>;
              })}
            </ul>
          </div>
        ) : done ? (
          <div className="my-2 rounded-full bg-green-soft px-4 py-2 text-sm font-medium text-green">
            Done: {extracted.length} of {ids.length} extracted
          </div>
        ) : example && (
          <div className="my-2 text-xs text-muted">↓ your PDFs come out like this</div>
        )}
        {(example || done) && <div className="h-6 w-px bg-line" />}
      </div>

      {(example || done) && <section className="card">
        <div className="flex flex-wrap items-center gap-2 border-b border-line p-4">
          <h2 className="font-semibold">{done ? "Your extracted data" : "Example output"}</h2>
          {!done && <span className="rounded-full bg-side px-2 py-0.5 text-xs text-muted">sample, 10 rows</span>}
          {done && extracted.length > 0 && (
            <div className="ml-auto flex gap-2">
              <Link href={extracted.length === 1 ? `/app/documents/${extracted[0]}` : "/app/documents"} className="btn">Review</Link>
              <ExportButton format="xlsx" ids={extracted} primary check={exportCheck(docs)} />
              <ExportButton format="csv" ids={extracted} check={exportCheck(docs)} />
            </div>
          )}
        </div>
        {done && extracted.length > 0 && <ExportReminder check={exportCheck(docs)} className="border-b border-line px-4 py-2" />}
        {done && docs.filter((d) => d.issues.some((i) => i.kind === "duplicate")).map((d) => (
          <p key={`dup-${d.id}`} className="flex flex-wrap items-center gap-2 border-b border-line bg-orange-soft px-4 py-2 text-sm text-orange">
            <span className="min-w-0 flex-1">{d.fileName}: {d.issues.find((i) => i.kind === "duplicate")!.message}</span>
            <Link href={`/app/documents/${d.id}`} className="btn px-2 py-1 text-xs">Review</Link>
          </p>
        ))}
        {failed.map((d) => (
          <p key={d.id} className="border-b border-line bg-red-soft px-4 py-2 text-sm text-red">✕ {d.fileName}: {d.error}</p>
        ))}
        {done && rows.length === 0 ? (
          <p className="p-8 text-center text-sm text-muted">Nothing could be extracted.</p>
        ) : (
          <div className="overflow-x-auto" tabIndex={0} role="region" aria-label="Uploaded files">
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-muted">
                <tr className="border-b border-line">
                  <th className="px-4 py-2.5 font-medium">Supplier</th>
                  <th className="px-4 py-2.5 font-medium">Invoice #</th>
                  <th className="px-4 py-2.5 font-medium">Date</th>
                  <th className="px-4 py-2.5 font-medium">Description</th>
                  <th className="px-4 py-2.5 text-right font-medium">Qty</th>
                  <th className="px-4 py-2.5 text-right font-medium">Unit price</th>
                  <th className="px-4 py-2.5 text-right font-medium">Line total</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r, k) => (
                  <tr key={`${done}-${k}`} className={`border-b border-line last:border-0 hover:bg-side ${done ? "fx-row" : ""}`} style={done ? { animationDelay: `${Math.min(k, 20) * 60}ms` } : undefined}>
                    <td className="px-4 py-2.5 font-medium whitespace-nowrap">{r.supplier ?? "—"}</td>
                    <td className="px-4 py-2.5 whitespace-nowrap">{r.number ?? "—"}</td>
                    <td className="px-4 py-2.5 whitespace-nowrap">{shortDate(r.date)}</td>
                    <td className="min-w-56 px-4 py-2.5">{r.description ?? "—"}</td>
                    <td className="px-4 py-2.5 text-right tabular-nums">{r.qty ?? "—"}</td>
                    <td className="px-4 py-2.5 text-right tabular-nums">{money(r.price)}</td>
                    <td className="px-4 py-2.5 text-right whitespace-nowrap tabular-nums">{money(r.total, r.currency)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>}
    </div>
  );
}

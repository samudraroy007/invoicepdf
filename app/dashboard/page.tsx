import Link from "next/link";
import { connection } from "next/server";
import { ArrowRight, Download } from "lucide-react";
import { AutoRefresh, StatusBadge } from "@/components/bits";
import { Dropzone } from "@/components/Dropzone";
import { MonthlyChart } from "@/components/MonthlyChart";
import { listDocuments } from "@/lib/db";
import { money, shortDate } from "@/lib/format";

export default async function Dashboard() {
  await connection();
  const docs = listDocuments();
  const count = (s: string) => docs.filter((d) => d.status === s).length;
  const stats = [
    { label: "Documents", value: docs.length, hint: "uploaded" },
    { label: "Needs review", value: count("needs_review"), hint: "flagged fields", tone: "text-orange" },
    { label: "Ready", value: count("ready"), hint: "clean or reviewed", tone: "text-green" },
    { label: "Line items", value: docs.reduce((s, d) => s + (d.invoice?.lineItems.length ?? 0), 0), hint: "extracted" },
  ];
  const busy = docs.some((d) => d.status === "queued" || d.status === "processing");

  return (
    <div className="space-y-6">
      <AutoRefresh active={busy} />
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Overview</h1>
        <p className="mt-1 text-sm text-muted">Upload supplier invoices, review what was extracted, export to Excel.</p>
      </div>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {stats.map((s) => (
          <div key={s.label} className="card p-4">
            <div className="text-sm text-muted">{s.label}</div>
            <div className={`mt-1 text-2xl font-semibold tracking-tight ${s.tone ?? ""}`}>{s.value}</div>
            <div className="text-xs text-muted">{s.hint}</div>
          </div>
        ))}
      </div>

      <div className="grid gap-4 xl:grid-cols-[1fr_340px]">
        <MonthlyChart docs={docs} />
        <div className="card p-4">
          <h2 className="mb-3 font-semibold">Upload invoices</h2>
          <Dropzone />
        </div>
      </div>

      <section className="card">
        <div className="flex flex-wrap items-center gap-2 border-b border-line p-4">
          <h2 className="font-semibold">Recent documents</h2>
          <div className="ml-auto flex gap-2">
            {docs.some((d) => d.invoice) && (
              <a href="/api/export?format=xlsx" className="btn"><Download className="size-4" /> Export all</a>
            )}
            <Link href="/documents" className="btn">View all <ArrowRight className="size-4" /></Link>
          </div>
        </div>
        {docs.length === 0 ? (
          <p className="p-8 text-center text-sm text-muted">
            No documents yet. Drop a PDF above, or try <code className="rounded bg-side px-1">samples/sample-invoice.pdf</code>.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-muted">
                <tr className="border-b border-line">
                  <th className="px-4 py-2.5 font-medium">Supplier</th>
                  <th className="px-4 py-2.5 font-medium">Invoice #</th>
                  <th className="px-4 py-2.5 font-medium">Date</th>
                  <th className="px-4 py-2.5 font-medium">Status</th>
                  <th className="px-4 py-2.5 font-medium">File</th>
                  <th className="px-4 py-2.5 text-right font-medium">Total</th>
                </tr>
              </thead>
              <tbody>
                {docs.slice(0, 6).map((d) => (
                  <tr key={d.id} className="border-b border-line last:border-0 hover:bg-side">
                    <td className="px-4 py-3 font-medium">
                      <Link href={`/documents/${d.id}`} className="hover:text-violet">{d.invoice?.supplierName ?? "—"}</Link>
                    </td>
                    <td className="px-4 py-3">{d.invoice?.invoiceNumber ?? "—"}</td>
                    <td className="px-4 py-3 whitespace-nowrap">{shortDate(d.invoice?.invoiceDate)}</td>
                    <td className="px-4 py-3"><StatusBadge status={d.status} /></td>
                    <td className="max-w-48 truncate px-4 py-3 text-muted">{d.fileName}</td>
                    <td className="px-4 py-3 text-right whitespace-nowrap tabular-nums">{money(d.invoice?.total, d.invoice?.currency)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

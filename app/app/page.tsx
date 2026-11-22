import type { Metadata } from "next";
import Link from "next/link";
import { connection } from "next/server";
import { AlertTriangle, ArrowRight, CheckCircle2, CloudUpload, Download, FileSpreadsheet, FileText, XCircle } from "lucide-react";
import { AutoRefresh, StatusBadge } from "@/components/bits";
import { MonthlyChart } from "@/components/MonthlyChart";
import { PageHeader, StatCard } from "@/components/ui";
import { listDocuments, read } from "@/lib/db";
import { money, shortDate } from "@/lib/format";

export const metadata: Metadata = { title: "Overview" };

const when = (iso: string) => new Date(iso).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });

export default async function Dashboard() {
  await connection();
  const docs = listDocuments();
  const { exports } = read();
  const count = (...s: string[]) => docs.filter((d) => s.includes(d.status)).length;
  const busy = count("queued", "processing") > 0;

  // Activity derived from real timestamps in the store, newest first.
  const activity = [
    ...docs.map((d) => {
      const name = d.invoice?.supplierName ?? d.fileName;
      if (d.status === "failed") return { at: d.updatedAt, icon: XCircle, tone: "text-red", text: `Extraction failed: ${d.fileName}`, href: `/app/documents/${d.id}` };
      if (d.status === "needs_review") return { at: d.updatedAt, icon: AlertTriangle, tone: "text-orange", text: `${name} needs review`, href: `/app/documents/${d.id}` };
      if (d.status === "ready") return { at: d.updatedAt, icon: CheckCircle2, tone: "text-green", text: `${name} is ready to export`, href: `/app/documents/${d.id}` };
      return { at: d.createdAt, icon: FileText, tone: "text-violet", text: `Uploaded ${d.fileName}`, href: `/app/documents/${d.id}` };
    }),
    ...exports.map((e) => ({ at: e.at, icon: FileSpreadsheet, tone: "text-muted", text: `Exported ${e.docIds.length} invoice${e.docIds.length === 1 ? "" : "s"} to ${e.format.toUpperCase()}`, href: "/app/exports" })),
  ]
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, 6);

  return (
    <div className="space-y-6">
      <AutoRefresh active={busy} />
      <PageHeader
        title="Overview"
        description="Upload supplier invoices, review what was extracted, export to Excel."
        actions={<Link href="/app/upload" className="btn-primary"><CloudUpload className="size-4" aria-hidden /> Upload invoices</Link>}
      />

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatCard label="Documents processed" value={docs.length - count("queued", "processing")} hint={busy ? `${count("queued", "processing")} in progress` : "all time"} />
        <StatCard label="Successful extractions" value={count("ready", "needs_review")} hint="data extracted" tone="text-green" />
        <StatCard label="Needs review" value={count("needs_review")} hint="flagged fields" tone="text-orange" />
        <StatCard label="Failed" value={count("failed")} hint="can be reprocessed" tone={count("failed") ? "text-red" : ""} />
      </div>

      {docs.length === 0 ? (
        <section className="card flex flex-col items-center gap-3 px-6 py-14 text-center">
          <span className="grid size-12 place-items-center rounded-xl bg-violet-soft text-violet"><CloudUpload className="size-6" aria-hidden /></span>
          <h2 className="text-lg font-semibold">Upload your first invoices</h2>
          <p className="max-w-md text-sm text-muted">Drop one or many supplier invoice PDFs. Extracted data appears here for review, ready to export to Excel or CSV.</p>
          <Link href="/app/upload" className="btn-primary mt-1">Upload invoices <ArrowRight className="size-4" aria-hidden /></Link>
        </section>
      ) : (
        <>
          <div className="grid gap-4 xl:grid-cols-[1fr_360px]">
            <MonthlyChart docs={docs} />
            <section className="card">
              <h2 className="border-b border-line p-4 font-semibold">Recent activity</h2>
              <ul className="divide-y divide-line">
                {activity.map((a, k) => (
                  <li key={k}>
                    <Link href={a.href} className="flex items-start gap-3 px-4 py-3 text-sm hover:bg-side">
                      <a.icon className={`mt-0.5 size-4 shrink-0 ${a.tone}`} aria-hidden />
                      <span className="min-w-0">
                        <span className="block truncate">{a.text}</span>
                        <span className="text-xs text-muted">{when(a.at)}</span>
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          </div>

          <section className="card">
            <div className="flex flex-wrap items-center gap-2 border-b border-line p-4">
              <h2 className="font-semibold">Recent documents</h2>
              <div className="ml-auto flex gap-2">
                {docs.some((d) => d.invoice) && (
                  <a href="/api/export?format=xlsx" className="btn"><Download className="size-4" aria-hidden /> Export all</a>
                )}
                <Link href="/app/documents" className="btn">View all <ArrowRight className="size-4" aria-hidden /></Link>
              </div>
            </div>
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
                        <Link href={`/app/documents/${d.id}`} className="hover:text-violet">{d.invoice?.supplierName ?? "—"}</Link>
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
          </section>
        </>
      )}
    </div>
  );
}

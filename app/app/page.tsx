import type { Metadata } from "next";
import Link from "next/link";
import { connection } from "next/server";
import { AlertTriangle, ArrowRight, CheckCircle2, CloudUpload, FileSpreadsheet, FileText, SearchCheck, Sheet, XCircle } from "lucide-react";
import { countsKey } from "@/lib/autorefresh";
import { AutoRefresh, HoverLink, StatusBadge } from "@/components/bits";
import { ExportButton } from "@/components/ExportButton";
import { MonthlyChart } from "@/components/MonthlyChart";
import { PageHeader, StatCard } from "@/components/ui";
import { repo } from "@/lib/repo";
import { pageOwner } from "@/lib/owner";
import { money, shortDate } from "@/lib/format";

export const metadata: Metadata = { title: "Overview" };

const when = (iso: string) => new Date(iso).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });

export default async function Dashboard() {
  await connection();
  const owner = await pageOwner();
  const [recent, active, stats, exports] = await Promise.all([
    repo.searchDocuments(owner, { size: 6 }),
    repo.searchDocuments(owner, { size: 6, sort: "activity" }),
    repo.documentStats(owner),
    repo.listExports(owner),
  ]);
  const count = (...s: string[]) => s.reduce((n, k) => n + (recent.statuses[k] ?? 0), 0);
  const busy = count("queued", "processing") > 0;

  // Activity derived from real timestamps in the store, newest first.
  const activity = [
    ...active.docs.map((d) => {
      const name = d.invoice?.supplierName ?? d.fileName;
      if (d.status === "failed") return { at: d.updatedAt, icon: XCircle, tone: "text-red", text: `Extraction failed: ${d.fileName}`, href: `/app/documents/${d.id}` };
      if (d.status === "needs_review") return { at: d.updatedAt, icon: AlertTriangle, tone: "text-orange", text: `${name} needs review`, href: `/app/documents/${d.id}` };
      if (d.status === "ready") return { at: d.updatedAt, icon: CheckCircle2, tone: "text-green", text: `${name} is ready to export`, href: `/app/documents/${d.id}` };
      return { at: d.createdAt, icon: FileText, tone: "text-blue", text: `Uploaded ${d.fileName}`, href: `/app/documents/${d.id}` };
    }),
    ...exports.map((e) => ({ at: e.at, icon: FileSpreadsheet, tone: "text-muted", text: `Exported ${e.docIds.length} invoice${e.docIds.length === 1 ? "" : "s"} to ${e.format.toUpperCase()}`, href: "/app/exports" })),
  ]
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, 6);

  if (recent.total === 0) return <Welcome />;

  return (
    <div className="space-y-6">
      <AutoRefresh active={busy} state={countsKey(recent.statuses)} />
      <PageHeader
        title="Overview"
        description="Upload supplier invoices, review what was extracted, export to Excel."
        actions={<>
          <Link href="/app/cleaner" className="btn"><Sheet className="size-4" aria-hidden /> Clean a spreadsheet</Link>
          <Link href="/app/upload" className="btn-primary"><CloudUpload className="size-4" aria-hidden /> Upload invoices</Link>
        </>}
      />

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatCard label="Documents processed" value={recent.total - count("queued", "processing")} hint={busy ? `${count("queued", "processing")} in progress` : "all time"} />
        <StatCard label="Successful extractions" value={count("ready", "needs_review")} hint="data extracted" tone="text-green" />
        <StatCard label="Needs review" value={count("needs_review")} hint="flagged fields" tone="text-orange" />
        <StatCard label="Failed" value={count("failed")} hint="can be reprocessed" tone={count("failed") ? "text-red" : ""} />
      </div>
      <p className="-mt-3 text-xs text-muted">
        {stats.pages.toLocaleString("en-US")} pages uploaded this month ·{" "}
        <Link href="/app/billing" className="text-accent underline">Plan and usage</Link>
      </p>

      <>
          <div className="grid gap-4 xl:grid-cols-[1fr_360px]">
            <MonthlyChart stats={stats} />
            <section className="card">
              <h2 className="border-b border-line p-4 font-semibold">Recent activity</h2>
              <ul className="divide-y divide-line">
                {activity.map((a, k) => (
                  <li key={k}>
                    <HoverLink href={a.href} className="flex items-start gap-3 px-4 py-3 text-sm hover:bg-side">
                      <a.icon className={`mt-0.5 size-4 shrink-0 ${a.tone}`} aria-hidden />
                      <span className="min-w-0">
                        <span className="block truncate">{a.text}</span>
                        <span className="text-xs text-muted">{when(a.at)}</span>
                      </span>
                    </HoverLink>
                  </li>
                ))}
              </ul>
            </section>
          </div>

          <section className="card">
            <div className="flex flex-wrap items-center gap-2 border-b border-line p-4">
              <h2 className="font-semibold">Recent documents</h2>
              <div className="ml-auto flex gap-2">
                {stats.check.count > 0 && (
                  <ExportButton format="xlsx" label="Export all" check={stats.check} />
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
                  {recent.docs.map((d) => (
                    <tr key={d.id} className="border-b border-line last:border-0 hover:bg-side">
                      <td className="px-4 py-3 font-medium">
                        <HoverLink href={`/app/documents/${d.id}`} className="hover:text-accent">{d.invoice?.supplierName ?? "—"}</HoverLink>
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
    </div>
  );
}

const STEPS = [
  { icon: CloudUpload, title: "Upload invoice PDFs", text: "Drop one invoice or a whole batch. Each file is checked before processing." },
  { icon: SearchCheck, title: "Review extracted information", text: "Check supplier, dates, totals and line items. Anything that doesn't add up is flagged." },
  { icon: FileSpreadsheet, title: "Export to Excel or CSV", text: "Download a workbook or a CSV ready for your books or accounting software." },
];

/** First visit: what the product does, the three steps, and one obvious first action. */
function Welcome() {
  return (
    <div className="mx-auto max-w-3xl space-y-6 py-4 sm:py-10">
      <div className="text-center">
        <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">Turn supplier invoices into spreadsheet rows</h1>
        <p className="mx-auto mt-2 max-w-xl text-sm leading-relaxed text-muted text-pretty sm:text-base">
          Upload invoice PDFs and InvoicePulls extracts the invoice details and line items for you to check and export.
        </p>
        <Link href="/app/upload" className="btn-primary mt-6 px-4 py-2.5 text-base">
          <CloudUpload className="size-4" aria-hidden /> Upload your first invoice
        </Link>
        <p className="mt-3 text-sm text-muted">
          Have a CSV or Excel file to tidy instead?{" "}
          <Link href="/app/cleaner" className="text-accent hover:underline">Open the Spreadsheet Cleaner</Link>
        </p>
      </div>
      <ol className="grid gap-3 sm:grid-cols-3">
        {STEPS.map((s, i) => (
          <li key={s.title} className="card p-4">
            <div className="flex items-center gap-2 text-sm font-medium">
              <span className="grid size-6 place-items-center rounded-full bg-accent-soft text-xs font-semibold text-accent">{i + 1}</span>
              {s.title}
            </div>
            <p className="mt-2 text-sm leading-relaxed text-muted">{s.text}</p>
          </li>
        ))}
      </ol>
    </div>
  );
}

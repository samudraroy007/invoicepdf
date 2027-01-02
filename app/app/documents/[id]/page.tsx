import { keptUntil } from "@/lib/retention";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ChevronLeft, ExternalLink, Info } from "lucide-react";
import { AutoRefresh, StatusBadge } from "@/components/bits";
import { FileJourney, ReadingScene, stageOf } from "@/components/FileJourney";
import { InvoiceEditor } from "@/components/InvoiceEditor";
import { DocumentActions } from "@/components/DocumentActions";
import { SupplierAccount } from "@/components/SupplierAccount";
import { QualityHold } from "@/components/QualityHold";
import { RetentionNotice } from "@/components/Retention";
import { blocking, holdSummary, pageList } from "@/lib/quality-messages";
import { repo } from "@/lib/repo";
import { pageWorkspace } from "@/lib/owner";
import { fileSize, shortDate } from "@/lib/format";
import { dupKey } from "@/lib/validate";

export const metadata = { title: "Review invoice" };

export default async function DocumentPage({ params }: PageProps<"/app/documents/[id]">) {
  const { id } = await params;
  const ws = await pageWorkspace();
  const doc = await repo.getDocument(ws.ownerId, id);
  if (!doc) notFound();
  const busy = doc.status === "queued" || doc.status === "processing";
  const hold = doc.status === "on_hold" ? holdSummary(doc.quality) : null;
  const supplier = doc.invoice?.supplierName;
  const accounts = ws.perks.integrations && supplier && dupKey(supplier) ? await repo.listSupplierAccounts(ws.ownerId) : null;
  const notes = (doc.quality?.warnings ?? []).filter((w) => w.level === "note");
  const accepted = doc.quality?.acknowledgedAt && blocking(doc.quality).length > 0;

  return (
    <div className="space-y-5">
      <AutoRefresh active={busy} state={doc.status} />
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0">
          <Link href="/app/documents" className="inline-flex items-center gap-1 text-sm text-muted hover:text-ink"><ChevronLeft className="size-4" /> Documents</Link>
          <h1 className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-2xl font-semibold tracking-tight">
            <span className="min-w-0 break-words">{doc.invoice?.supplierName ?? doc.fileName}</span> <StatusBadge status={doc.status} />
          </h1>
          <p className="mt-1 text-sm break-words text-muted">
            {doc.fileName} · {doc.pages} page{doc.pages === 1 ? "" : "s"} · {fileSize(doc.size)} · uploaded {shortDate(doc.createdAt)}          </p>
        </div>
        <div className="ml-auto"><DocumentActions id={doc.id} fileName={doc.fileName} hasData={!!doc.invoice} processing={busy || !!hold} corrections={doc.review?.corrections.length ?? 0} /></div>
      </div>

      <RetentionNotice id={doc.id} expiresAt={keptUntil(doc, ws.perks.retentionDays)} days={ws.perks.retentionDays} />

      {doc.status === "failed" && (
        <div role="alert" className="rounded-xl bg-red-soft p-4 text-sm text-red">
          <strong>Extraction failed.</strong> {doc.error} You can reprocess it, or delete it and upload a better copy.
        </div>
      )}

      {hold && <QualityHold id={doc.id} fileName={doc.fileName} title={hold.title} reasons={hold.reasons} />}
      {(accepted || notes.length > 0) && !hold && (
        <div className="flex gap-2 rounded-xl bg-panel p-3 text-sm text-muted">
          <Info className="mt-0.5 size-4 shrink-0" aria-hidden />
          <div>
            {accepted && <p className="text-orange">You continued despite quality warnings on this file. Check every value against the original PDF.</p>}
            {notes.map((n) => <p key={n.code}>{n.message}{n.pages.length ? ` (${pageList(n.pages)})` : ""}.</p>)}
          </div>
        </div>
      )}

      <div className="grid grid-cols-[minmax(0,1fr)] gap-5 xl:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
        {/* On phones the extracted data comes first; the PDF follows. */}
        <div className="card order-last overflow-hidden xl:sticky xl:top-5 xl:order-none xl:self-start">
          <div className="flex items-center border-b border-line px-3 py-2 text-sm">
            <span className="font-medium">Original PDF</span>
            <a href={`/api/documents/${doc.id}/file`} target="_blank" rel="noopener" className="ml-auto inline-flex items-center gap-1 text-accent hover:underline">Open in new tab <ExternalLink className="size-3.5" aria-hidden /></a>
          </div>
          <iframe id="pdf-preview" src={`/api/documents/${doc.id}/file`} title={`PDF preview of ${doc.fileName}`} className="h-[60vh] w-full bg-side xl:h-[75vh]" />
        </div>
        {hold ? null : doc.invoice && !busy ? (
          <div className="space-y-4">
            {accounts && <SupplierAccount key={supplier} supplier={supplier!} account={accounts.get(dupKey(supplier)) ?? null} known={[...new Set(accounts.values())].sort()} />}
            <InvoiceEditor key={doc.updatedAt} doc={doc} />
          </div>
        ) : (
          <div className="space-y-4">
            <div className="card flex flex-col items-center justify-center gap-2 p-10 text-center text-sm text-muted" role="status">
              {busy ? (
                <>
                  <ReadingScene />
                  <div className="my-4 w-full max-w-md"><FileJourney name={doc.fileName} stage={stageOf(doc.status)} /></div>
                  <span>This page updates automatically. Editing is available once extraction finishes.</span>
                </>
              ) : (
                <span>No extracted data. Reprocess this document to try again.</span>
              )}
            </div>
            {busy && <InvoiceSkeleton />}
          </div>
        )}
      </div>
    </div>
  );
}

/** Placeholder shaped like InvoiceEditor: key details, edit fields, line items. */
function InvoiceSkeleton() {
  return (
    <div className="space-y-4 motion-safe:animate-pulse" aria-hidden>
      <div className="card p-4">
        <div className="mb-3 h-5 w-40 rounded-md bg-line" />
        <div className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3">
          {Array.from({ length: 9 }, (_, i) => (
            <div key={i}>
              <div className="h-4 w-16 rounded-md bg-line" />
              <div className="mt-1 h-5 w-4/5 rounded-md bg-line" />
            </div>
          ))}
        </div>
      </div>
      <div className="card p-4">
        <div className="mb-3 h-5 w-36 rounded-md bg-line" />
        <div className="grid gap-3 sm:grid-cols-2">
          {Array.from({ length: 6 }, (_, i) => (
            <div key={i}>
              <div className="h-4 w-24 rounded-md bg-line" />
              <div className="mt-1 h-9 rounded-lg bg-line" />
            </div>
          ))}
        </div>
      </div>
      <div className="card">
        <div className="border-b border-line p-4"><div className="h-5 w-24 rounded-md bg-line" /></div>
        <div className="divide-y divide-line">
          {Array.from({ length: 4 }, (_, i) => (
            <div key={i} className="flex gap-4 px-4 py-3">
              <div className="h-5 flex-1 rounded-md bg-line" />
              <div className="h-5 w-12 rounded-md bg-line" />
              <div className="h-5 w-20 rounded-md bg-line" />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

import Link from "next/link";
import { notFound } from "next/navigation";
import { ChevronLeft } from "lucide-react";
import { AutoRefresh, StatusBadge } from "@/components/bits";
import { InvoiceEditor } from "@/components/InvoiceEditor";
import { ReprocessButton } from "@/components/ReprocessButton";
import { isId, listDocuments } from "@/lib/db";
import { fileSize } from "@/lib/format";

export const metadata = { title: "Review invoice" };

export default async function DocumentPage({ params }: PageProps<"/app/documents/[id]">) {
  const { id } = await params;
  const doc = isId(id) ? listDocuments().find((d) => d.id === id) : undefined;
  if (!doc) notFound();
  const busy = doc.status === "queued" || doc.status === "processing";

  return (
    <div className="space-y-5">
      <AutoRefresh active={busy} />
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0">
          <Link href="/app/documents" className="inline-flex items-center gap-1 text-sm text-muted hover:text-ink"><ChevronLeft className="size-4" /> Documents</Link>
          <h1 className="mt-1 flex flex-wrap items-center gap-3 text-2xl font-semibold tracking-tight">
            <span className="truncate">{doc.invoice?.supplierName ?? doc.fileName}</span> <StatusBadge status={doc.status} />
          </h1>
          <p className="mt-1 text-sm text-muted">
            {doc.fileName} · {doc.pages} page{doc.pages === 1 ? "" : "s"} · {fileSize(doc.size)}
            {doc.extractor && ` · extracted by ${{ claude: "Claude (AI)", gemini: "Gemini (AI, testing)", heuristic: "heuristic rules (no AI)" }[doc.extractor]}`}
          </p>
        </div>
        {!busy && <div className="ml-auto"><ReprocessButton id={doc.id} /></div>}
      </div>

      {doc.status === "failed" && (
        <div className="rounded-xl bg-red-soft p-4 text-sm text-red">
          <strong>Extraction failed.</strong> {doc.error}
        </div>
      )}

      <div className="grid gap-5 xl:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
        <div className="card overflow-hidden xl:sticky xl:top-5 xl:self-start">
          <iframe src={`/api/documents/${doc.id}/file`} title={`PDF preview of ${doc.fileName}`} className="h-[70vh] w-full bg-side" />
        </div>
        {doc.invoice && !busy ? (
          <InvoiceEditor key={doc.updatedAt} doc={doc} />
        ) : (
          <div className="card grid place-items-center p-10 text-sm text-muted">
            {busy ? "Extracting data… this page updates automatically." : "No extracted data yet."}
          </div>
        )}
      </div>
    </div>
  );
}

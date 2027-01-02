import { keptUntil } from "@/lib/retention";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ChevronLeft, ExternalLink } from "lucide-react";
import { AutoRefresh, StatusBadge } from "@/components/bits";
import { FileJourney, ReadingScene, stageOf } from "@/components/FileJourney";
import { RetentionNotice } from "@/components/Retention";
import { StatementEditor } from "@/components/Statements";
import { fileSize, shortDate } from "@/lib/format";
import { pageWorkspace } from "@/lib/owner";
import { repo } from "@/lib/repo";

export const metadata = { title: "Review statement" };

export default async function StatementPage({ params }: PageProps<"/app/statements/[id]">) {
  const { id } = await params;
  const ws = await pageWorkspace();
  const doc = await repo.getStatement(ws.ownerId, id);
  if (!doc) notFound();
  const busy = doc.status === "queued" || doc.status === "processing";
  return (
    <div className="space-y-5">
      <AutoRefresh active={busy} state={doc.status} />
      <div>
        <Link href="/app/statements" className="inline-flex items-center gap-1 text-sm text-muted hover:text-ink"><ChevronLeft className="size-4" /> Bank statements</Link>
        <h1 className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-2xl font-semibold tracking-tight">
          <span className="min-w-0 break-words">{doc.statement?.bankName ?? doc.fileName}</span> <StatusBadge status={doc.status} />
        </h1>
        <p className="mt-1 text-sm break-words text-muted">
          {doc.fileName} · {doc.pages} page{doc.pages === 1 ? "" : "s"} · {fileSize(doc.size)} · uploaded {shortDate(doc.createdAt)} ·{" "}
          <a href={`/api/documents/${doc.id}/file`} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-accent hover:underline">Open PDF <ExternalLink className="size-3.5" aria-hidden /></a>
        </p>
      </div>
      <RetentionNotice id={doc.id} expiresAt={keptUntil(doc, ws.perks.retentionDays)} days={ws.perks.retentionDays} />
      {doc.status === "failed" && <div role="alert" className="rounded-xl bg-red-soft p-4 text-sm text-red"><strong>Reading failed.</strong> {doc.error}</div>}
      {busy && (
        <div className="card space-y-5 p-8" role="status">
          <ReadingScene />
          <div className="mx-auto max-w-md"><FileJourney name={doc.fileName} stage={stageOf(doc.status)} /></div>
          <p className="text-center text-sm text-muted">This page updates by itself.</p>
        </div>
      )}
      {doc.statement && !busy && <StatementEditor key={doc.updatedAt} doc={doc} />}
    </div>
  );
}

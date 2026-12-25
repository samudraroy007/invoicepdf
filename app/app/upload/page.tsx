import type { Metadata } from "next";
import { connection } from "next/server";
import { FileCheck2, Layers, ScanLine } from "lucide-react";
import { PageHeader } from "@/components/ui";
import { UploadFlow } from "@/components/UploadFlow";
import { repo } from "@/lib/repo";
import { pageWorkspace } from "@/lib/owner";
import { MAX_FILES, MAX_MB, MAX_PAGES } from "@/lib/extract";
import { direct } from "@/lib/direct-upload";
import { SUPABASE_KEY } from "@/lib/supabase/config";
import { RETENTION_DAYS } from "@/lib/retention";

export const metadata: Metadata = { title: "Upload invoices" };

export default async function UploadPage() {
  await connection(); // reads stored documents per request (duplicate check)
  const ws = await pageWorkspace();
  const [uploaded, clients] = await Promise.all([repo.listDocumentMeta(ws.ownerId), ws.perks.clientFolders ? repo.listClients(ws.ownerId) : []]);
  const tips = [
    { icon: FileCheck2, title: "PDFs and photos", text: `PDF, JPG or PNG, up to ${MAX_MB} MB and ${MAX_PAGES} pages per file. Password-protected or damaged PDFs can't be read.` },
    { icon: Layers, title: "Batch upload", text: `Up to ${MAX_FILES} files at a time. Each file is checked and processed on its own, so one bad file doesn't stop the rest.` },
    { icon: ScanLine, title: "Digital or scanned", text: "Scans are checked for blank pages, low resolution, faint or blurred text and tilt before extraction. Handwriting isn't reliably supported." },
  ];
  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <PageHeader title="Upload invoices" description={`Drop supplier invoice PDFs or photos of bills. Get clean rows back, ready for your books. For your privacy, each document is deleted ${ws.perks.retentionDays} days after upload${ws.perks.retentionDays > RETENTION_DAYS ? " unless you keep it longer" : ""}.`} />
      <div className="grid gap-3 sm:grid-cols-3">
        {tips.map((t) => (
          <div key={t.title} className="flex gap-3 rounded-xl border border-line p-3">
            <t.icon className="mt-0.5 size-4 shrink-0 text-violet" aria-hidden />
            <div>
              <div className="text-sm font-medium">{t.title}</div>
              <p className="text-xs leading-relaxed text-muted">{t.text}</p>
            </div>
          </div>
        ))}
      </div>
      <UploadFlow maxMb={MAX_MB} maxFiles={MAX_FILES} uploaded={uploaded} directKey={direct.client && SUPABASE_KEY ? SUPABASE_KEY : undefined} clients={clients} />
    </div>
  );
}

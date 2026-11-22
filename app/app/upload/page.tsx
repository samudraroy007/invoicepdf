import type { Metadata } from "next";
import { FileCheck2, Layers, ScanLine } from "lucide-react";
import { PageHeader } from "@/components/ui";
import { UploadFlow } from "@/components/UploadFlow";
import { MAX_MB, MAX_PAGES } from "@/lib/extract";

export const metadata: Metadata = { title: "Upload invoices" };

export default function UploadPage() {
  const tips = [
    { icon: FileCheck2, title: "PDF only", text: `Up to ${MAX_MB} MB and ${MAX_PAGES} pages per file. Password-protected PDFs can't be read.` },
    { icon: Layers, title: "Batch upload", text: "Select or drop many invoices at once. Each file is checked and processed on its own." },
    { icon: ScanLine, title: "Digital or scanned", text: "Scanned invoices need AI extraction. Heuristic mode reads digital PDFs only." },
  ];
  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <PageHeader title="Upload invoices" description="Drop supplier invoice PDFs. Get clean rows back, ready for your books." />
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
      <UploadFlow maxMb={MAX_MB} />
    </div>
  );
}

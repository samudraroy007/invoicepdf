import { UploadFlow } from "@/components/UploadFlow";

export default function UploadHome() {
  return (
    <div className="mx-auto max-w-5xl space-y-4">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Convert invoices to Excel</h1>
        <p className="mt-1 text-sm text-muted">Drop supplier invoice PDFs. Get clean rows back, ready for your books.</p>
      </div>
      <UploadFlow />
    </div>
  );
}

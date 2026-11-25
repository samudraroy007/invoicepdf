import Link from "next/link";
import { FileX } from "lucide-react";
import { EmptyState } from "@/components/ui";

export default function DocumentNotFound() {
  return (
    <div className="card mx-auto max-w-xl">
      <EmptyState icon={FileX} title="Document not found" action={<><Link href="/app/documents" className="btn-primary">Back to documents</Link><Link href="/app/upload" className="btn">Upload invoices</Link></>}>
        It may have been deleted, or the link is incorrect.
      </EmptyState>
    </div>
  );
}

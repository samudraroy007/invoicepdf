import type { Metadata } from "next";
import Link from "next/link";
import { Landmark } from "lucide-react";
import { statusKey } from "@/lib/autorefresh";
import { AutoRefresh } from "@/components/bits";
import { StatementUpload, StatementsTable } from "@/components/Statements";
import { EmptyState, PageHeader } from "@/components/ui";
import { pageWorkspace } from "@/lib/owner";
import { direct } from "@/lib/direct-upload";
import { repo } from "@/lib/repo";
import { SUPABASE_KEY } from "@/lib/supabase/config";

export const metadata: Metadata = { title: "Bank statements" };

export default async function StatementsPage() {
  const ws = await pageWorkspace();
  const docs = await repo.listStatements(ws.ownerId);
  return (
    <div className="space-y-5">
      <AutoRefresh active={docs.some((d) => d.status === "queued" || d.status === "processing")} state={statusKey(docs)} />
      <PageHeader title="Bank statements" description="Turn bank statement PDFs into Excel, with every running balance checked." />
      {ws.bank ? <StatementUpload directKey={direct.client && SUPABASE_KEY ? SUPABASE_KEY : undefined} /> : (
        <div className="card flex flex-wrap items-center gap-3 p-4 text-sm">
          <Landmark className="size-5 text-violet" aria-hidden />
          <p className="min-w-0 flex-1 text-muted">Bank statements are an add-on to any paid plan.{ws.member ? " Ask your team owner to add it." : ""}</p>
          {!ws.member && <Link href="/app/billing" className="btn-primary">Add bank statements</Link>}
        </div>
      )}
      {docs.length ? <StatementsTable docs={docs} /> : (
        <div className="card"><EmptyState icon={Landmark} title="No statements yet">Statements you upload appear here. Pages count towards your monthly allowance.</EmptyState></div>
      )}
    </div>
  );
}

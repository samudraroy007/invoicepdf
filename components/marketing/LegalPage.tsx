import Link from "next/link";
import type { ReactNode } from "react";
import { BRAND } from "@/lib/brand";

const DOCS = [["Terms of service", "/terms"], ["Privacy policy", "/privacy"], ["Refund and cancellation", "/refund"], ["Data processing addendum", "/dpa"], ["Accessibility", "/accessibility"]] as const;

/** Shell for legal pages: title, last-updated date and links between the policies. */
export function LegalPage({ title, children }: { title: string; children: ReactNode }) {
  return (
    <article className="mx-auto max-w-3xl px-4 py-16 sm:px-6">
      <h1 className="text-3xl font-semibold tracking-tight">{title}</h1>
      <p className="mt-2 text-sm text-muted">Last updated {BRAND.legal.updated}</p>
      <nav aria-label="Legal documents" className="mt-4 flex flex-wrap gap-x-4 gap-y-1 text-sm">
        {DOCS.map(([label, href]) => <Link key={href} href={href} className="text-violet hover:underline">{label}</Link>)}
      </nav>
      <div className="mt-8 space-y-6 text-sm leading-relaxed text-muted [&_a]:text-violet [&_a]:underline [&_h2]:text-base [&_h2]:font-semibold [&_h2]:text-ink [&_li]:mt-1 [&_p+p]:mt-2 [&_strong]:text-ink [&_ul]:mt-2 [&_ul]:list-disc [&_ul]:pl-5">{children}</div>
    </article>
  );
}

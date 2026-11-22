import type { ReactNode } from "react";
import { BRAND } from "@/lib/brand";

/** Shell for legal pages. Content is a draft until reviewed by a lawyer. */
export function LegalPage({ title, children }: { title: string; children: ReactNode }) {
  return (
    <article className="mx-auto max-w-3xl px-4 py-16 sm:px-6">
      <h1 className="text-3xl font-semibold tracking-tight">{title}</h1>
      <p className="mt-4 rounded-lg bg-orange-soft px-3 py-2 text-sm text-orange">
        Draft: this page is being finalized and is not yet a binding policy. Questions: <a className="underline" href={`mailto:${BRAND.supportEmail}`}>{BRAND.supportEmail}</a>
      </p>
      <div className="mt-8 space-y-6 text-sm leading-relaxed text-muted [&_h2]:text-base [&_h2]:font-semibold [&_h2]:text-ink">{children}</div>
    </article>
  );
}

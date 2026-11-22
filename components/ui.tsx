import Link from "next/link";
import type { ReactNode } from "react";
import { BRAND } from "@/lib/brand";

export function BrandMark({ className = "size-7" }: { className?: string }) {
  return (
    <span className={`grid grid-cols-2 gap-0.5 ${className}`} aria-hidden>
      <span className="rounded-sm bg-ink" /><span className="rounded-sm bg-violet" />
      <span className="rounded-sm bg-cyan" /><span className="rounded-sm bg-ink" />
    </span>
  );
}

export function Logo({ href = "/", sub }: { href?: string; sub?: string }) {
  return (
    <Link href={href} className="flex items-center gap-2.5 rounded-md focus-visible:outline-2 focus-visible:outline-violet">
      <BrandMark />
      <span className="leading-tight">
        <span className="block font-semibold tracking-tight">{BRAND.name}</span>
        {sub && <span className="block text-xs text-muted">{sub}</span>}
      </span>
    </Link>
  );
}

export function PageHeader({ title, description, actions }: { title: ReactNode; description?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-end gap-3">
      <div className="min-w-0">
        <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
        {description && <p className="mt-1 text-sm text-muted">{description}</p>}
      </div>
      {actions && <div className="ml-auto flex flex-wrap gap-2">{actions}</div>}
    </div>
  );
}

export function StatCard({ label, value, hint, tone = "" }: { label: string; value: ReactNode; hint?: string; tone?: string }) {
  return (
    <div className="card p-4">
      <div className="text-sm text-muted">{label}</div>
      <div className={`mt-1 text-2xl font-semibold tracking-tight tabular-nums ${tone}`}>{value}</div>
      {hint && <div className="text-xs text-muted">{hint}</div>}
    </div>
  );
}

/** Marks UI that is not wired to a backend yet, so placeholder content is never mistaken for real data. */
export function PreviewNote({ children }: { children: ReactNode }) {
  return <p className="rounded-lg border border-dashed border-line bg-side px-3 py-2 text-xs text-muted">{children}</p>;
}

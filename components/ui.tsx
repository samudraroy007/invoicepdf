import Link from "next/link";
import type { ComponentType, ReactNode } from "react";
import { BRAND } from "@/lib/brand";

export function BrandMark({ className = "size-7" }: { className?: string }) {
  return (
    <span className={`grid grid-cols-2 gap-0.5 ${className}`} aria-hidden>
      <span className="rounded-sm bg-ink" /><span className="rounded-sm bg-chart" />
      <span className="rounded-sm bg-chart-2" /><span className="rounded-sm bg-ink" />
    </span>
  );
}

export function Logo({ href = "/", sub }: { href?: string; sub?: string }) {
  return (
    <Link href={href} className="flex items-center gap-2.5 rounded-md focus-visible:outline-2 focus-visible:outline-accent">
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
        <h1 className="text-2xl font-medium tracking-tight">{title}</h1>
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
      <div className="mt-1 flex items-center gap-2 font-mono text-2xl tracking-tight">
        {value}{tone && <span className={`size-2 rounded-full bg-current ${tone}`} aria-hidden />}
      </div>
      {hint && <div className="text-xs text-muted">{hint}</div>}
    </div>
  );
}

/** Centered "nothing here yet" block with an optional next action. */
export function EmptyState({ icon: Icon, title, children, action }: { icon: ComponentType<{ className?: string }>; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-3 px-6 py-12 text-center">
      <span className="grid size-11 place-items-center rounded-xl bg-accent-soft text-accent"><Icon className="size-5" /></span>
      <h2 className="text-base font-semibold">{title}</h2>
      {children && <div className="max-w-md text-sm leading-relaxed text-muted text-pretty">{children}</div>}
      {action && <div className="mt-1 flex flex-wrap justify-center gap-2">{action}</div>}
    </div>
  );
}

/** Marks UI that is not wired to a backend yet, so placeholder content is never mistaken for real data. */
export function PreviewNote({ children }: { children: ReactNode }) {
  return <p className="rounded-lg border border-dashed border-line bg-side px-3 py-2 text-xs text-muted">{children}</p>;
}

import Link from "next/link";
import { param } from "@/lib/format";

export function Logo() {
  return (
    <Link href="/admin/dashboard" className="flex items-center gap-2.5 rounded-md focus-visible:outline-2 focus-visible:outline-accent">
      <span className="grid size-7 grid-cols-2 gap-0.5" aria-hidden>
        <span className="rounded-sm bg-ink" /><span className="rounded-sm bg-chart" />
        <span className="rounded-sm bg-chart-2" /><span className="rounded-sm bg-ink" />
      </span>
      <span className="leading-tight">
        <span className="block font-semibold tracking-tight">InvoicePulls</span>
        <span className="block text-xs text-muted">Admin hub</span>
      </span>
    </Link>
  );
}

export function PageTitle({ title, sub }: { title: string; sub?: React.ReactNode }) {
  return (
    <div className="mb-6">
      <h1 className="text-2xl font-medium tracking-tight break-words">{title}</h1>
      {sub && <p className="text-sm text-muted mt-1">{sub}</p>}
    </div>
  );
}

/** A card with a titled header, like the main app's. */
export function Section({ title, sub, tone = "", children }: { title: string; sub?: React.ReactNode; tone?: string; children: React.ReactNode }) {
  return (
    <section className="card overflow-hidden">
      <div className="border-b border-line p-4">
        <h2 className={`font-semibold ${tone}`}>{title}</h2>
        {sub && <p className="mt-1 text-sm text-muted">{sub}</p>}
      </div>
      {children}
    </section>
  );
}

/** The ?ok= / ?error= message a server action sent back. */
export function Notice({ sp }: { sp: Record<string, string | string[] | undefined> }) {
  const ok = param(sp.ok), error = param(sp.error);
  if (!ok && !error) return null;
  return (
    <p role={error ? "alert" : "status"} className={`mb-4 rounded-lg px-3 py-2 text-sm ${error ? "bg-red-soft text-red" : "bg-green-soft text-green"}`}>
      {error || ok}
    </p>
  );
}

const TONE: Record<string, string> = {
  up: "bg-green-soft text-green",
  down: "bg-red-soft text-red",
  active: "bg-green-soft text-green",
  authenticated: "bg-green-soft text-green",
  ready: "bg-green-soft text-green",
  pending: "bg-orange-soft text-orange",
  halted: "bg-red-soft text-red",
  failed: "bg-red-soft text-red",
  needs_review: "bg-orange-soft text-orange",
  paid: "bg-green-soft text-green",
  captured: "bg-green-soft text-green",
  issued: "bg-orange-soft text-orange",
  expired: "bg-red-soft text-red",
  off: "bg-red-soft text-red", // an admin whose access is turned off
};

export function Badge({ value }: { value: string | null | undefined }) {
  if (!value) return <span className="text-muted">-</span>;
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 text-xs font-medium whitespace-nowrap ${TONE[value] ?? "bg-side text-muted"}`}>
      <span className="size-1.5 rounded-full bg-current" aria-hidden />
      <span className="inline-block first-letter:uppercase">{value.replace("_", " ")}</span>
    </span>
  );
}

/** Hidden field telling a server action which page to return to. */
export const Back = ({ to }: { to: string }) => <input type="hidden" name="back" value={to} />;

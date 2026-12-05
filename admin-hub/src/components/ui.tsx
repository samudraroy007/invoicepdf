import { param } from "@/lib/format";

export function PageTitle({ title, sub }: { title: string; sub?: React.ReactNode }) {
  return (
    <div className="mb-6">
      <h1 className="text-2xl font-semibold">{title}</h1>
      {sub && <p className="text-sm text-muted mt-1">{sub}</p>}
    </div>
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
};

export function Badge({ value }: { value: string | null | undefined }) {
  if (!value) return <span className="text-muted">-</span>;
  return <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium ${TONE[value] ?? "bg-side text-muted"}`}>{value.replace("_", " ")}</span>;
}

/** Hidden field telling a server action which page to return to. */
export const Back = ({ to }: { to: string }) => <input type="hidden" name="back" value={to} />;

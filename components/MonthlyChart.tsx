import { money } from "@/lib/format";
import type { Doc } from "@/lib/schema";

/** Invoice totals and tax per month (by invoice date) for the most common currency. */
export function MonthlyChart({ docs }: { docs: Doc[] }) {
  const invoices = docs.map((d) => d.invoice).filter((i) => i?.invoiceDate && i.total !== null);
  const counts = new Map<string, number>();
  invoices.forEach((i) => i!.currency && counts.set(i!.currency, (counts.get(i!.currency) ?? 0) + 1));
  const currency = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;

  const now = new Date();
  const months = Array.from({ length: 6 }, (_, k) => {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 5 + k, 1));
    const key = d.toISOString().slice(0, 7);
    const inMonth = invoices.filter((i) => i!.invoiceDate!.startsWith(key) && i!.currency === currency);
    return {
      key,
      label: d.toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" }),
      total: inMonth.reduce((s, i) => s + i!.total!, 0),
      tax: inMonth.reduce((s, i) => s + (i!.taxAmount ?? 0), 0),
      count: inMonth.length,
    };
  });

  const max = Math.max(...months.map((m) => m.total), 1);
  const step = niceStep(max / 4);
  const top = step * 4;
  const grand = months.reduce((s, m) => s + m.total, 0);

  return (
    <div className="card grid gap-4 p-4 lg:grid-cols-[1fr_220px]">
      <div className="min-w-0">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="font-semibold">Invoiced per month</h2>
          <span className="rounded-md border border-line px-2 py-1 text-xs text-muted">Last 6 months{currency ? ` · ${currency}` : ""}</span>
        </div>
        <div className="relative flex h-56 gap-2 pl-14">
          {[4, 3, 2, 1, 0].map((k) => (
            <div key={k} className="absolute right-0 left-14 flex items-center border-t border-dashed border-line" style={{ bottom: `${(k / 4) * 100}%` }}>
              <span className="absolute -left-14 w-12 -translate-y-1/2 text-right text-[11px] text-muted">{compact(step * k)}</span>
            </div>
          ))}
          {months.map((m) => (
            <div key={m.key} className="group relative flex flex-1 items-end justify-center gap-1">
              <div className="w-1/4 max-w-5 rounded-t-md bg-violet transition group-hover:opacity-80" style={{ height: `${(m.total / top) * 100}%` }} />
              <div className="w-1/4 max-w-5 rounded-t-md bg-cyan transition group-hover:opacity-80" style={{ height: `${(m.tax / top) * 100}%` }} />
              {m.count > 0 && (
                <div className="pointer-events-none absolute bottom-full z-10 mb-2 hidden w-44 rounded-lg border border-line bg-panel p-2.5 text-xs shadow-lg group-hover:block">
                  <Row color="bg-violet" label="Total" value={money(m.total)} />
                  <Row color="bg-cyan" label="Tax" value={money(m.tax)} />
                  <Row color="bg-orange" label="Invoices" value={String(m.count)} />
                </div>
              )}
            </div>
          ))}
        </div>
        <div className="mt-2 flex gap-2 pl-14">
          {months.map((m) => (
            <div key={m.key} className="flex-1 text-center text-[11px] text-muted">{m.label}</div>
          ))}
        </div>
      </div>
      <div className="flex flex-col gap-3">
        <div className="card p-4">
          <div className="text-sm text-muted">Total invoiced</div>
          <div className="mt-1 text-2xl font-semibold tracking-tight">{money(grand)}</div>
          <div className="mt-2 text-xs text-muted">{months[0].label} – {months[5].label}{currency ? ` · ${currency} only` : ""}</div>
        </div>
        <div className="card space-y-2 p-4 text-xs">
          <Legend color="bg-violet" label="Invoice total" />
          <Legend color="bg-cyan" label="Tax" />
          <Legend color="bg-orange" label="Invoice count (hover)" />
        </div>
      </div>
    </div>
  );
}

const Legend = ({ color, label }: { color: string; label: string }) => (
  <div className="flex items-center gap-2"><span className={`size-2 rounded-full ${color}`} />{label}</div>
);
const Row = ({ color, label, value }: { color: string; label: string; value: string }) => (
  <div className="flex items-center gap-2 py-0.5"><span className={`size-2 rounded-full ${color}`} /><span className="text-muted">{label}</span><span className="ml-auto font-medium">{value}</span></div>
);

function niceStep(raw: number) {
  const p = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 2.5, 5, 10].map((m) => m * p).find((s) => s >= raw)!;
}
const compact = (n: number) => n.toLocaleString("en-US", { notation: "compact", maximumFractionDigits: 1 });

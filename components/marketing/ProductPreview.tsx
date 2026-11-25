import { AlertTriangle, Download, FileText } from "lucide-react";
import { StatusBadge } from "../bits";

// Illustration only: values come from the synthetic sample invoice in samples/sample-invoice.pdf.
const FIELDS: [string, string, boolean?][] = [
  ["Supplier", "Northwind Office Supply LLC"],
  ["Invoice #", "INV-2026-0142"],
  ["Invoice date", "2026-10-14"],
  ["Due date", "2026-11-13"],
  ["Customer", "Harbor Street Bakery", true],
  ["Currency", "USD"],
];
const LINES: [string, number, string, string][] = [
  ["Copy paper A4 (box)", 10, "42.50", "425.00"],
  ["Toner cartridge TN-760", 3, "89.00", "267.00"],
  ["Desk organizer", 4, "12.25", "49.00"],
];

export function ProductPreview() {
  return (
    <figure className="overflow-hidden rounded-2xl border border-line bg-panel shadow-[0_24px_60px_-24px_rgba(20,26,46,0.25)]" aria-label="Example of the invoice review screen">
      <div className="flex items-center gap-2 border-b border-line bg-side px-4 py-2.5">
        <span className="flex gap-1.5" aria-hidden><span className="size-2.5 rounded-full bg-line" /><span className="size-2.5 rounded-full bg-line" /><span className="size-2.5 rounded-full bg-line" /></span>
        <span className="ml-2 flex min-w-0 items-center gap-1.5 truncate text-xs text-muted"><FileText className="size-3.5 shrink-0" aria-hidden /> sample-invoice.pdf</span>
        <span className="ml-auto rounded-full bg-panel px-2 py-0.5 text-[11px] text-muted ring-1 ring-line">Example</span>
      </div>
      <div className="space-y-4 p-4 sm:p-5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold">Northwind Office Supply LLC</span>
          <StatusBadge status="needs_review" />
          <span className="ml-auto inline-flex items-center gap-1.5 rounded-lg bg-violet px-2.5 py-1 text-xs font-medium text-white"><Download className="size-3.5" aria-hidden /> Excel</span>
        </div>
        <div className="flex items-start gap-2 rounded-lg bg-orange-soft px-3 py-2 text-xs text-orange">
          <AlertTriangle className="mt-px size-3.5 shrink-0" aria-hidden /> Customer name: marked as uncertain, check it against the PDF
        </div>
        <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          {FIELDS.map(([k, v, flag]) => (
            <div key={k} className={`rounded-lg border px-2.5 py-1.5 ${flag ? "border-orange bg-orange-soft/60" : "border-line"}`}>
              <dt className="text-[11px] text-muted">{k}</dt>
              <dd className="truncate text-sm font-medium">{v}</dd>
            </div>
          ))}
        </dl>
        <table className="w-full text-xs">
          <thead className="text-left text-muted">
            <tr className="border-b border-line"><th className="py-1.5 font-medium">Description</th><th className="py-1.5 text-right font-medium">Qty</th><th className="hidden py-1.5 text-right font-medium sm:table-cell">Unit price</th><th className="py-1.5 text-right font-medium">Total</th></tr>
          </thead>
          <tbody className="tabular-nums">
            {LINES.map(([d, q, p, t]) => (
              <tr key={d} className="border-b border-line last:border-0"><td className="py-1.5">{d}</td><td className="py-1.5 text-right">{q}</td><td className="hidden py-1.5 text-right sm:table-cell">{p}</td><td className="py-1.5 text-right">{t}</td></tr>
            ))}
          </tbody>
          <tfoot className="tabular-nums">
            <tr><td colSpan={2} className="pt-2 text-muted sm:hidden">Total</td><td colSpan={3} className="hidden pt-2 text-muted sm:table-cell">Subtotal 741.00 · Tax 61.13 · Total</td><td className="pt-2 text-right font-semibold">802.13 USD</td></tr>
          </tfoot>
        </table>
      </div>
    </figure>
  );
}

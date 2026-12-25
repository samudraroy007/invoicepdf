import { AlertTriangle, Check, Download, FileText } from "lucide-react";
import { EXAMPLE } from "@/lib/example";
import { money } from "@/lib/format";
import { StatusBadge } from "../bits";

const inv = EXAMPLE.invoice;
const FIELDS: [string, string, string][] = [
  ["supplierName", "Supplier", inv.supplierName],
  ["supplierTaxId", "Supplier tax ID", inv.supplierTaxId],
  ["customerName", "Customer", inv.customerName],
  ["invoiceNumber", "Invoice number", inv.invoiceNumber],
  ["invoiceDate", "Invoice date", inv.invoiceDate],
  ["dueDate", "Due date", inv.dueDate],
  ["subtotal", "Subtotal", money(inv.subtotal, inv.currency)],
  ["taxAmount", "Tax", money(inv.taxAmount, inv.currency)],
  ["total", "Total", money(inv.total, inv.currency)],
];

/** One fixed sample and its saved result (lib/example.ts). Takes no file and calls nothing. */
export function Example() {
  return (
    <div className="card overflow-hidden">
      <div className="flex flex-wrap items-center gap-3 border-b border-line bg-side px-5 py-4">
        <span className="font-semibold">{EXAMPLE.fileName}</span>
        <StatusBadge status={EXAMPLE.status} />
        <div className="flex flex-wrap gap-2 sm:ml-auto">
          <a href="/example/pdf" target="_blank" className="btn"><FileText className="size-4" aria-hidden /> See the original PDF</a>
          <a href="/example/excel" download="example-invoice.xlsx" className="btn-primary"><Download className="size-4" aria-hidden /> Download the Excel file</a>
        </div>
      </div>
      <div className="grid gap-8 p-5 lg:grid-cols-2">
        <table className="w-full self-start text-sm">
          <caption className="pb-2 text-left font-medium">Invoice details</caption>
          <thead className="text-left text-muted">
            <tr className="border-b border-line"><th scope="col" className="py-2 font-medium">Field</th><th scope="col" className="py-2 font-medium">Value</th><th scope="col" className="py-2 font-medium">Check</th></tr>
          </thead>
          <tbody>
            {FIELDS.map(([field, label, value]) => (
              <tr key={field} className="border-b border-line last:border-0">
                <th scope="row" className="py-2 pr-3 text-left font-normal text-muted">{label}</th>
                <td className="py-2 pr-3 font-medium">{value}</td>
                <td className="py-2 whitespace-nowrap">
                  {EXAMPLE.issues.some((i) => i.field === field)
                    ? <span className="inline-flex items-center gap-1 text-orange"><AlertTriangle className="size-3.5" aria-hidden /> Check this</span>
                    : <span className="inline-flex items-center gap-1 text-green"><Check className="size-3.5" aria-hidden /> OK</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <table className="w-full self-start text-sm tabular-nums">
          <caption className="pb-2 text-left font-medium">Line items</caption>
          <thead className="text-muted">
            <tr className="border-b border-line"><th scope="col" className="py-2 text-left font-medium">Description</th><th scope="col" className="py-2 text-right font-medium">Qty</th><th scope="col" className="py-2 text-right font-medium">Unit price</th><th scope="col" className="py-2 text-right font-medium">Total</th></tr>
          </thead>
          <tbody>
            {inv.lineItems.map((l) => (
              <tr key={l.description} className="border-b border-line last:border-0">
                <td className="py-2 pr-3">{l.description}</td><td className="py-2 text-right">{l.quantity}</td><td className="py-2 text-right">{money(l.unitPrice)}</td><td className="py-2 text-right">{money(l.lineTotal)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

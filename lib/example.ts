// The home page's example: samples/sample-invoice.pdf (a made-up bill) and what the app read from it, saved here so that
// showing it costs nothing. Never import extraction code from here; tests/example.test.ts checks that, and that this
// still matches what the app reads from the file.
import { emptyInvoice, type Doc, type LineItem } from "./schema.ts";

const line = (description: string, quantity: number, unitPrice: number, lineTotal: number): LineItem => ({
  description, sku: null, quantity, unit: null, unitPrice, discount: null, taxRate: null, taxAmount: null, lineTotal, sourcePage: null, hsnCode: null,
});
const check = "Marked as uncertain during extraction. Check it against the PDF";

export const EXAMPLE = {
  id: "example", userId: "example", fileName: "sample-invoice.pdf", size: 0, pages: 1, status: "needs_review", extractor: "heuristic", error: null,
  invoice: {
    ...emptyInvoice(),
    supplierName: "Northwind Office Supply LLC", supplierTaxId: "74-1234567", customerName: "Harbor Street Bakery",
    invoiceNumber: "INV-2026-0142", invoiceDate: "2026-10-14", dueDate: "2026-11-13", currency: "USD", poNumber: "PO-8831", paymentTerms: "Net 30",
    subtotal: 741, taxAmount: 61.13, total: 802.13,
    lineItems: [line("Copy paper A4 (box)", 10, 42.5, 425), line("Toner cartridge TN-760", 3, 89, 267), line("Desk organizer", 4, 12.25, 49)],
    uncertainFields: ["supplierName", "customerName"],
  },
  issues: ["supplierName", "customerName"].map((field) => ({ field, kind: "uncertain", severity: "warning", message: check })),
  createdAt: "2026-10-14T00:00:00.000Z", updatedAt: "2026-10-14T00:00:00.000Z",
} satisfies Doc;

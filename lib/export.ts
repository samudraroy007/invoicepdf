import ExcelJS from "exceljs";
import { csvCell as cell } from "./cleaner/csv.ts";
import type { Doc } from "./schema.ts";

const MONEY = "#,##0.00";
const date = (s: string | null) => (s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T00:00:00Z`) : s);
const STATUS: Record<Doc["status"], string> = {
  on_hold: "Waiting for confirmation", queued: "Queued", processing: "Processing", needs_review: "Needs review", ready: "Ready", failed: "Failed",
};
// Shown in every export so unverified rows are obvious in the file itself.
const reviewed = (d: Doc) => (d.review?.reviewedAt ? d.review.reviewedAt.slice(0, 10) : "Not reviewed");

type Col = { header: string; key: string; width: number; style?: Partial<ExcelJS.Style> };
const m = (header: string, key: string): Col => ({ header, key, width: 14, style: { numFmt: MONEY } });
const d = (header: string, key: string): Col => ({ header, key, width: 12, style: { numFmt: "yyyy-mm-dd" } });

function sheet(wb: ExcelJS.Workbook, name: string, columns: Col[], rows: Record<string, unknown>[]) {
  const ws = wb.addWorksheet(name, { views: [{ state: "frozen", ySplit: 1 }] });
  ws.columns = columns;
  ws.addRows(rows);
  ws.getRow(1).font = { bold: true };
  ws.getRow(1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF1F0FD" } };
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } };
}

export async function buildXlsx(docs: Doc[]): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = "InvoicePDF";
  const withInv = docs.filter((x) => x.invoice);

  sheet(wb, "Invoice Summary", [
    { header: "Supplier", key: "supplier", width: 28 },
    { header: "Invoice Number", key: "number", width: 18 },
    d("Invoice Date", "date"), d("Due Date", "due"),
    { header: "Customer", key: "customer", width: 24 },
    { header: "Currency", key: "currency", width: 9 },
    m("Subtotal", "subtotal"), m("Tax", "tax"), m("Total", "total"), m("Amount Paid", "paid"), m("Amount Due", "dueAmt"),
    { header: "Status", key: "status", width: 13 },
    { header: "Reviewed", key: "reviewed", width: 13 },
    { header: "Open Issues", key: "open", width: 11 },
    { header: "Source File", key: "file", width: 28 },
  ], withInv.map((doc) => ({ doc, ...doc })).map(({ doc, invoice: i, status, fileName, issues }) => ({
    supplier: i!.supplierName, number: i!.invoiceNumber, date: date(i!.invoiceDate), due: date(i!.dueDate),
    customer: i!.customerName, currency: i!.currency, subtotal: i!.subtotal, tax: i!.taxAmount, total: i!.total,
    paid: i!.amountPaid, dueAmt: i!.amountDue, status: STATUS[status], reviewed: reviewed(doc), open: issues.length, file: fileName,
  })));

  sheet(wb, "Line Items", [
    { header: "Invoice Number", key: "number", width: 18 },
    { header: "Supplier", key: "supplier", width: 28 },
    { header: "Description", key: "desc", width: 40 },
    { header: "SKU", key: "sku", width: 14 },
    { header: "Quantity", key: "qty", width: 10 },
    { header: "Unit", key: "unit", width: 8 },
    m("Unit Price", "price"), m("Discount", "disc"),
    { header: "Tax Rate %", key: "rate", width: 10 },
    m("Tax Amount", "taxAmt"), m("Line Total", "lineTotal"),
    { header: "Currency", key: "currency", width: 9 },
  ], withInv.flatMap(({ invoice: i }) => i!.lineItems.map((l) => ({
    number: i!.invoiceNumber, supplier: i!.supplierName, desc: l.description, sku: l.sku, qty: l.quantity,
    unit: l.unit, price: l.unitPrice, disc: l.discount, rate: l.taxRate, taxAmt: l.taxAmount, lineTotal: l.lineTotal,
    currency: i!.currency,
  }))));

  sheet(wb, "Extraction Issues", [
    { header: "Invoice Number", key: "number", width: 18 },
    { header: "Field", key: "field", width: 22 },
    { header: "Issue", key: "issue", width: 60 },
    { header: "Severity", key: "sev", width: 10 },
    { header: "Source Page", key: "page", width: 11 },
    { header: "Source File", key: "file", width: 28 },
  ], withInv.flatMap(({ invoice: i, issues, fileName }) => issues.map((x) => ({
    number: i!.invoiceNumber, field: x.field, issue: x.message, sev: x.severity, page: x.page ?? null, file: fileName,
  }))));

  return Buffer.from(await wb.xlsx.writeBuffer());
}

/** Flat CSV for accounting imports: one row per line item, invoice fields repeated. */
export function buildCsv(docs: Doc[]): string {
  const header = ["Supplier", "Invoice Number", "Invoice Date", "Due Date", "Customer", "Currency", "Subtotal", "Tax", "Total",
    "Amount Due", "Description", "SKU", "Quantity", "Unit", "Unit Price", "Line Tax", "Line Total", "Status", "Reviewed", "Open Issues"];
  const rows = docs.filter((x) => x.invoice).flatMap((doc) => {
    const { invoice: i, status } = doc;
    const head = [i!.supplierName, i!.invoiceNumber, i!.invoiceDate, i!.dueDate, i!.customerName, i!.currency,
      i!.subtotal, i!.taxAmount, i!.total, i!.amountDue];
    const items = i!.lineItems.length ? i!.lineItems : [null];
    return items.map((l) => [...head, l?.description, l?.sku, l?.quantity, l?.unit, l?.unitPrice, l?.taxAmount, l?.lineTotal, STATUS[status], reviewed(doc), doc.issues.length]);
  });
  return "﻿" + [header, ...rows].map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";
}

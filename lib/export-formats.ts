// Export layouts beyond the standard Excel/CSV: saved templates (the user's own columns) and files that accounting
// software imports (Tally XML, Zoho Books, QuickBooks Online and Xero bill CSVs). Pure: no I/O, safe for the browser
// (the template editor reads TEMPLATE_FIELDS).
import { csvCell } from "./cleaner/csv.ts";
import type { Doc, Invoice, LineItem, TemplateColumn } from "./schema.ts";
import { GSTIN_SHAPE, normalizeTaxId } from "./tax-ids.ts";
import { dupKey } from "./validate.ts";

/** The tax ID when it is shaped like a GSTIN (GST fields must not carry an EIN or VAT number). */
const gstin = (id: string | null) => (id && GSTIN_SHAPE.test(normalizeTaxId(id)) ? normalizeTaxId(id) : null);

/** The account/ledger remembered per supplier (repo.listSupplierAccounts). */
export type SupplierAccounts = ReadonlyMap<string, string>;
export const accountOf = (accounts: SupplierAccounts, inv: Invoice) => accounts.get(dupKey(inv.supplierName)) ?? null;
const NONE: SupplierAccounts = new Map();

type Row = { doc: Doc; inv: Invoice; line: LineItem | null; client: string | null; account: string | null };
type Field = { label: string; line?: boolean; get: (r: Row) => unknown };

const reviewed = (d: Doc) => (d.review?.reviewedAt ? d.review.reviewedAt.slice(0, 10) : "Not reviewed");

/** Every field a template can use. `line` fields give one row per line item; without any, one row per invoice. */
export const TEMPLATE_FIELDS: Record<string, Field> = {
  supplier: { label: "Supplier", get: (r) => r.inv.supplierName },
  supplierTaxId: { label: "Supplier tax ID / GSTIN", get: (r) => r.inv.supplierTaxId },
  supplierAddress: { label: "Supplier address", get: (r) => r.inv.supplierAddress },
  customer: { label: "Customer", get: (r) => r.inv.customerName },
  customerTaxId: { label: "Customer tax ID / GSTIN", get: (r) => r.inv.customerTaxId },
  invoiceNumber: { label: "Invoice number", get: (r) => r.inv.invoiceNumber },
  invoiceDate: { label: "Invoice date", get: (r) => r.inv.invoiceDate },
  dueDate: { label: "Due date", get: (r) => r.inv.dueDate },
  currency: { label: "Currency", get: (r) => r.inv.currency },
  poNumber: { label: "PO number", get: (r) => r.inv.poNumber },
  paymentTerms: { label: "Payment terms", get: (r) => r.inv.paymentTerms },
  subtotal: { label: "Subtotal", get: (r) => r.inv.subtotal },
  discount: { label: "Discount", get: (r) => r.inv.discount },
  tax: { label: "Tax", get: (r) => r.inv.taxAmount },
  total: { label: "Total", get: (r) => r.inv.total },
  amountPaid: { label: "Amount paid", get: (r) => r.inv.amountPaid },
  amountDue: { label: "Amount due", get: (r) => r.inv.amountDue },
  client: { label: "Client folder", get: (r) => r.client },
  account: { label: "Account / ledger", get: (r) => r.account },
  reviewed: { label: "Reviewed", get: (r) => reviewed(r.doc) },
  openIssues: { label: "Open issues", get: (r) => r.doc.issues.length },
  file: { label: "Source file", get: (r) => r.doc.fileName },
  description: { label: "Line description", line: true, get: (r) => r.line?.description },
  sku: { label: "Line SKU", line: true, get: (r) => r.line?.sku },
  hsn: { label: "Line HSN/SAC", line: true, get: (r) => r.line?.hsnCode },
  quantity: { label: "Line quantity", line: true, get: (r) => r.line?.quantity },
  unit: { label: "Line unit", line: true, get: (r) => r.line?.unit },
  unitPrice: { label: "Line unit price", line: true, get: (r) => r.line?.unitPrice },
  lineDiscount: { label: "Line discount", line: true, get: (r) => r.line?.discount },
  taxRate: { label: "Line tax rate %", line: true, get: (r) => r.line?.taxRate },
  lineTax: { label: "Line tax", line: true, get: (r) => r.line?.taxAmount },
  lineTotal: { label: "Line total", line: true, get: (r) => r.line?.lineTotal },
};

/** Problems with a template the browser sent, or null when it can be saved. */
export function templateError(name: unknown, columns: unknown): string | null {
  if (typeof name !== "string" || !name.trim() || name.trim().length > 80) return "Give the template a name of up to 80 characters.";
  if (!Array.isArray(columns) || !columns.length || columns.length > 60) return "Pick between 1 and 60 columns.";
  for (const c of columns) {
    if (!c || typeof c.field !== "string" || !Object.hasOwn(TEMPLATE_FIELDS, c.field)) return "A column uses an unknown field.";
    if (typeof c.header !== "string" || !c.header.trim() || c.header.length > 80) return "Every column needs a name of up to 80 characters.";
  }
  return null;
}

function rows(docs: Doc[], clients: Map<string, string>, perLine: boolean, accounts: SupplierAccounts): Row[] {
  return docs.filter((d) => d.invoice).flatMap((doc) => {
    const inv = doc.invoice!;
    const client = (doc.clientId && clients.get(doc.clientId)) || null;
    const lines: (LineItem | null)[] = perLine && inv.lineItems.length ? inv.lineItems : [null];
    return lines.map((line) => ({ doc, inv, line, client, account: accountOf(accounts, inv) }));
  });
}

/** A template's header and rows (values as stored: numbers stay numbers, dates stay YYYY-MM-DD). */
export function templateTable(docs: Doc[], columns: TemplateColumn[], clients = new Map<string, string>(), accounts = NONE) {
  const fields = columns.map((c) => TEMPLATE_FIELDS[c.field]);
  const data = rows(docs, clients, fields.some((f) => f.line), accounts).map((r) => fields.map((f) => f.get(r) ?? null));
  return { header: columns.map((c) => c.header.trim()), rows: data };
}

const toCsv = (table: unknown[][]) => "﻿" + table.map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";

export const templateCsv = (docs: Doc[], columns: TemplateColumn[], clients?: Map<string, string>, accounts?: SupplierAccounts) => {
  const t = templateTable(docs, columns, clients, accounts);
  return toCsv([t.header, ...t.rows]);
};

// ---------- accounting software ----------
// Purchase bills from supplier invoices. The account is the one remembered for the supplier. Accounts and tax codes differ in every
// company's books, so a supplier without one gets a neutral default and the user maps them during import (Zoho Books and QuickBooks show a mapping step; Xero uses its template).

const lineRows = (docs: Doc[], accounts: SupplierAccounts) => rows(docs, new Map(), true, accounts);
/** A line's amount before tax: the line total, or qty × price − discount when the total is missing. */
export const net = (l: LineItem | null, inv: Invoice) =>
  l ? (l.lineTotal ?? (l.quantity !== null && l.unitPrice !== null ? l.quantity * l.unitPrice - (l.discount ?? 0) : null)) : (inv.subtotal ?? inv.total);

export function zohoBillsCsv(docs: Doc[], accounts = NONE) {
  const header = ["Bill Date", "Bill Number", "Vendor Name", "GST Identification Number (GSTIN)", "Due Date", "Currency Code",
    "Item Name", "Description", "HSN/SAC", "Quantity", "Rate", "Tax Percentage", "Item Total", "Account"];
  return toCsv([header, ...lineRows(docs, accounts).map(({ inv, line, account }) => [inv.invoiceDate, inv.invoiceNumber, inv.supplierName, gstin(inv.supplierTaxId),
    inv.dueDate ?? inv.invoiceDate, inv.currency, line?.sku ?? line?.description ?? "Invoice total", line?.description, line?.hsnCode,
    line?.quantity ?? 1, line?.unitPrice ?? net(line, inv), line?.taxRate, net(line, inv), account ?? "Cost of Goods Sold"])]);
}

export function quickBooksBillsCsv(docs: Doc[], accounts = NONE) {
  const header = ["Bill No", "Supplier", "Bill Date", "Due Date", "Terms", "Memo", "Account", "Line Description", "Line Amount", "Line Tax Amount", "Currency"];
  return toCsv([header, ...lineRows(docs, accounts).map(({ inv, line, account }) => [inv.invoiceNumber, inv.supplierName, inv.invoiceDate, inv.dueDate ?? inv.invoiceDate,
    inv.paymentTerms, inv.poNumber && `PO ${inv.poNumber}`, account ?? "Cost of Goods Sold", line?.description ?? "Invoice total", net(line, inv),
    line ? line.taxAmount : inv.taxAmount, inv.currency])]);
}

/** Xero's own "Bills" import template headers (an asterisk marks a column Xero requires). */
export function xeroBillsCsv(docs: Doc[], accounts = NONE) {
  const header = ["*ContactName", "*InvoiceNumber", "*InvoiceDate", "*DueDate", "InventoryItemCode", "*Description", "*Quantity",
    "*UnitAmount", "*AccountCode", "*TaxType", "TaxAmount", "Currency"];
  return toCsv([header, ...lineRows(docs, accounts).map(({ inv, line, account }) => [inv.supplierName, inv.invoiceNumber, inv.invoiceDate, inv.dueDate ?? inv.invoiceDate,
    line?.sku, line?.description ?? "Invoice total", line?.quantity ?? 1, line?.unitPrice ?? net(line, inv), account ?? "300",
    "", line ? line.taxAmount : inv.taxAmount, inv.currency])]);
}

const xml = (s: unknown) => String(s ?? "").replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`);
const amt = (n: number) => n.toFixed(2);

/**
 * TallyPrime / Tally.ERP 9 XML (Gateway of Tally → Import → Transactions). One Purchase voucher per invoice: the
 * supplier is credited the total, the supplier's remembered ledger (else "Purchase") is debited the total minus tax and "Input GST" the tax, so every voucher
 * balances. Supplier, Purchase and Input GST ledgers are created if missing; a remembered ledger is the user's own and is
 * never created, since a "Create" could move it to another group. Invoices without a total are left out.
 */
export function tallyXml(docs: Doc[], accounts = NONE) {
  const invs = docs.filter((d) => d.invoice?.total != null).map((d) => ({ d, i: d.invoice! }));
  const party = (i: Invoice) => i.supplierName?.trim() || "Unknown supplier";
  const ledger = (name: string, parent: string, gstin?: string | null) =>
    `<TALLYMESSAGE xmlns:UDF="TallyUDF"><LEDGER NAME="${xml(name)}" ACTION="Create"><NAME.LIST><NAME>${xml(name)}</NAME></NAME.LIST><PARENT>${parent}</PARENT>${gstin ? `<PARTYGSTIN>${xml(gstin)}</PARTYGSTIN>` : ""}</LEDGER></TALLYMESSAGE>`;
  const suppliers = new Map(invs.map(({ i }) => [party(i), gstin(i.supplierTaxId)]));
  const entry = (name: string, debit: boolean, n: number) =>
    `<ALLLEDGERENTRIES.LIST><LEDGERNAME>${xml(name)}</LEDGERNAME><ISDEEMEDPOSITIVE>${debit ? "Yes" : "No"}</ISDEEMEDPOSITIVE><AMOUNT>${amt(debit ? -n : n)}</AMOUNT></ALLLEDGERENTRIES.LIST>`;
  const vouchers = invs.map(({ d, i }) => {
    const total = i.total!, tax = i.taxAmount ?? 0;
    const date = (/^\d{4}-\d{2}-\d{2}$/.test(i.invoiceDate ?? "") ? i.invoiceDate! : d.createdAt.slice(0, 10)).replaceAll("-", "");
    return `<TALLYMESSAGE xmlns:UDF="TallyUDF"><VOUCHER VCHTYPE="Purchase" ACTION="Create"><DATE>${date}</DATE><VOUCHERTYPENAME>Purchase</VOUCHERTYPENAME>` +
      `<REFERENCE>${xml(i.invoiceNumber)}</REFERENCE><PARTYLEDGERNAME>${xml(party(i))}</PARTYLEDGERNAME><NARRATION>${xml(`Invoice ${i.invoiceNumber ?? ""} from ${d.fileName}`)}</NARRATION>` +
      `<PERSISTEDVIEW>Accounting Voucher View</PERSISTEDVIEW>` +
      entry(party(i), false, total) + entry(accountOf(accounts, i) ?? "Purchase", true, total - tax) + (tax ? entry("Input GST", true, tax) : "") +
      `</VOUCHER></TALLYMESSAGE>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<ENVELOPE><HEADER><TALLYREQUEST>Import Data</TALLYREQUEST></HEADER><BODY><IMPORTDATA>` +
    `<REQUESTDESC><REPORTNAME>Vouchers</REPORTNAME></REQUESTDESC><REQUESTDATA>` +
    [...suppliers].map(([name, gstin]) => ledger(name, "Sundry Creditors", gstin)).join("") +
    ledger("Purchase", "Purchase Accounts") + ledger("Input GST", "Duties &amp; Taxes") +
    vouchers.join("") + `</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>\n`;
}

export const ACCOUNTING_FORMATS = {
  tally: { label: "Tally (XML)", ext: "xml", type: "application/xml; charset=utf-8", build: tallyXml },
  zoho: { label: "Zoho Books (CSV)", ext: "csv", type: "text/csv; charset=utf-8", build: zohoBillsCsv },
  quickbooks: { label: "QuickBooks Online (CSV)", ext: "csv", type: "text/csv; charset=utf-8", build: quickBooksBillsCsv },
  xero: { label: "Xero (CSV)", ext: "csv", type: "text/csv; charset=utf-8", build: xeroBillsCsv },
} as const;
export type AccountingFormat = keyof typeof ACCOUNTING_FORMATS;

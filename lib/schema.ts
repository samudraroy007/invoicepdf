import * as z from "zod/v4";

// null = not present on the document. 0 = the document says zero. Never conflate.
const money = z.number().nullable();
const text = z.string().nullable();

export const LineItemSchema = z.object({
  description: text,
  sku: text.describe("SKU / product code"),
  quantity: z.number().nullable(),
  unit: text.describe("e.g. hrs, pcs, kg"),
  unitPrice: money,
  discount: money.describe("discount amount on this line"),
  taxRate: z.number().nullable().describe("percent, e.g. 20 for 20%"),
  taxAmount: money,
  lineTotal: money,
  sourcePage: z.number().nullable().describe("1-based page number the line appears on"),
});

export const InvoiceSchema = z.object({
  supplierName: text,
  supplierAddress: text,
  supplierTaxId: text,
  customerName: text,
  customerAddress: text,
  customerTaxId: text,
  invoiceNumber: text,
  invoiceDate: text.describe("ISO date YYYY-MM-DD"),
  dueDate: text.describe("ISO date YYYY-MM-DD"),
  currency: text.describe("ISO 4217 code, only if evidenced on the document"),
  poNumber: text,
  paymentTerms: text,
  subtotal: money,
  discount: money,
  taxAmount: money,
  total: money,
  amountPaid: money,
  amountDue: money,
  bankDetails: text,
  notes: text,
  lineItems: z.array(LineItemSchema),
  uncertainFields: z
    .array(z.string())
    .describe("names of fields above whose value you are not confident about"),
});

export type LineItem = z.infer<typeof LineItemSchema>;
export type Invoice = z.infer<typeof InvoiceSchema>;

export type Issue = { field: string; message: string; severity: "error" | "warning"; page?: number | null };

export type DocStatus = "queued" | "processing" | "needs_review" | "ready" | "failed";

export type Doc = {
  id: string;
  fileName: string;
  size: number;
  pages: number;
  status: DocStatus;
  extractor: "claude" | "gemini" | "heuristic" | null;
  error: string | null;
  invoice: Invoice | null;
  issues: Issue[];
  createdAt: string;
  updatedAt: string;
};

export type ExportRecord = { id: string; at: string; format: "xlsx" | "csv"; docIds: string[] };

export const emptyInvoice = (): Invoice => ({
  supplierName: null, supplierAddress: null, supplierTaxId: null,
  customerName: null, customerAddress: null, customerTaxId: null,
  invoiceNumber: null, invoiceDate: null, dueDate: null, currency: null,
  poNumber: null, paymentTerms: null, subtotal: null, discount: null,
  taxAmount: null, total: null, amountPaid: null, amountDue: null,
  bankDetails: null, notes: null, lineItems: [], uncertainFields: [],
});

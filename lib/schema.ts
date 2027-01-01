import * as z from "zod/v4";
import type { Quality } from "./quality-messages.ts";
import type { Statement } from "./statement.ts";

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
  hsnCode: text.default(null).describe("HSN or SAC code (Indian GST invoices), digits only"),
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

/**
 * sourcePage is 1-based. Extractors can return 0, negatives or fractions; those name no real page, so the page is
 * unknown (null) rather than guessed. Applied after parsing so the schema sent to AI providers stays unchanged.
 */
export const dropInvalidPages = (inv: Invoice): Invoice => ({
  ...inv,
  lineItems: inv.lineItems.map((l) => ({ ...l, sourcePage: Number.isInteger(l.sourcePage) && l.sourcePage! > 0 ? l.sourcePage : null })),
});

/** missing: not found · uncertain: extractor flagged it · mismatch: numbers don't reconcile · invalid: malformed value
 * ambiguous: characters that OCR often confuses · duplicate · quality: document-level scan/handwriting concern */
export type IssueKind = "missing" | "uncertain" | "mismatch" | "invalid" | "ambiguous" | "duplicate" | "quality";
/** relatedId: the other document a duplicate flag matches. */
export type Issue = { field: string; message: string; severity: "error" | "warning"; page?: number | null; kind?: IssueKind; relatedId?: string };

/** on_hold: stored but not extracted, waiting for the user to accept quality warnings. New uploads never get it; older files may still have it. */
export type DocStatus = "on_hold" | "queued" | "processing" | "needs_review" | "ready" | "failed";

export type Correction = { field: string; from: unknown; to: unknown; at: string };
/** Simple review record: when the invoice was marked reviewed and which values the user changed since extraction. */
export type ReviewRecord = { reviewedAt: string | null; corrections: Correction[] };

export type Doc = {
  id: string;
  /** Owner: the Supabase user id from the verified session (LOCAL_OWNER without accounts). Documents stored before
   * ownership existed have none at runtime and are visible to nobody until `npm run assign-owner` assigns them. */
  userId: string;
  fileName: string;
  size: number;
  pages: number;
  status: DocStatus;
  extractor: "claude" | "openai" | "gemini" | "openrouter" | "heuristic" | null;
  error: string | null;
  invoice: Invoice | null;
  issues: Issue[];
  /** Pre-extraction quality assessment (absent on documents uploaded before it existed). */
  quality?: Quality | null;
  review?: ReviewRecord;
  /** Absent = an invoice. Bank statements (the add-on) live beside invoices but are never listed, checked or exported as invoices. */
  kind?: "bank_statement";
  /** A bank statement's extracted data (kind "bank_statement" only). */
  statement?: Statement | null;
  /** Client folder (Pro and Business); absent or null = not filed. */
  clientId?: string | null;
  /** When the document and its PDF are permanently deleted unless extended (lib/retention.ts). Set by the store on insert. */
  expiresAt?: string;
  createdAt: string;
  updatedAt: string;
};

export const EXPORT_FORMATS = ["xlsx", "csv", "tally", "zoho", "quickbooks", "xero", "template"] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];
export type ExportRecord = { id: string; userId: string; at: string; format: ExportFormat; docIds: string[] };

export type Client = { id: string; name: string };
/** A saved export layout: which fields, in which order, under which column names. */
export type TemplateColumn = { field: string; header: string };
export type ExportTemplate = { id: string; name: string; columns: TemplateColumn[] };

export const emptyInvoice = (): Invoice => ({
  supplierName: null, supplierAddress: null, supplierTaxId: null,
  customerName: null, customerAddress: null, customerTaxId: null,
  invoiceNumber: null, invoiceDate: null, dueDate: null, currency: null,
  poNumber: null, paymentTerms: null, subtotal: null, discount: null,
  taxAmount: null, total: null, amountPaid: null, amountDue: null,
  bankDetails: null, notes: null, lineItems: [], uncertainFields: [],
});

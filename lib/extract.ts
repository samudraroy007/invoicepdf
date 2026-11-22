import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { extractText, getDocumentProxy } from "unpdf";
import { emptyInvoice, InvoiceSchema, type Invoice, type LineItem } from "./schema.ts";

export type Extractor = "claude" | "heuristic";

export const activeExtractor = (): Extractor =>
  process.env.EXTRACTOR === "heuristic" || !process.env.ANTHROPIC_API_KEY ? "heuristic" : "claude";

export const MAX_MB = Number(process.env.MAX_UPLOAD_MB ?? 20);
export const MAX_PAGES = Number(process.env.MAX_PAGES ?? 50);

/** Checks real file contents, not the client-supplied MIME type. Returns page count or an error message. */
export async function inspectPdf(buf: Buffer): Promise<{ pages: number } | { error: string }> {
  if (buf.length > MAX_MB * 1024 * 1024) return { error: `File is larger than ${MAX_MB} MB` };
  if (!buf.subarray(0, 1024).toString("latin1").includes("%PDF-")) return { error: "Not a PDF file" };
  try {
    const pdf = await getDocumentProxy(new Uint8Array(buf));
    if (pdf.numPages > MAX_PAGES) return { error: `PDF has ${pdf.numPages} pages; limit is ${MAX_PAGES}` };
    return { pages: pdf.numPages };
  } catch (e) {
    const name = (e as Error).name;
    return { error: name === "PasswordException" ? "PDF is password-protected" : "PDF is corrupt or unreadable" };
  }
}

export async function extractInvoice(buf: Buffer): Promise<{ invoice: Invoice; extractor: Extractor }> {
  const extractor = activeExtractor();
  return { invoice: extractor === "claude" ? await withClaude(buf) : await withHeuristics(buf), extractor };
}

// ---------- Claude (handles digital and scanned PDFs natively, no separate OCR step) ----------

const SYSTEM = `You extract data from supplier invoices for bookkeepers.
Rules:
- Copy values exactly as printed. Never guess or invent. If a field is not on the document, use null.
- 0 only when the document shows zero; null when absent.
- Dates as YYYY-MM-DD. If day/month order is ambiguous, pick the most likely from context and list the field in uncertainFields.
- currency: ISO 4217 code only when evidenced (code, unambiguous symbol, or country context). "$" alone is ambiguous: list currency in uncertainFields.
- Numbers as plain numbers without thousands separators, keeping the printed decimal precision.
- One lineItems entry per printed line item, with sourcePage.
- List any field you are not confident about in uncertainFields.`;

let client: Anthropic | null = null;

async function withClaude(buf: Buffer): Promise<Invoice> {
  client ??= new Anthropic({ maxRetries: 3 }); // SDK retries 429/5xx with exponential backoff
  const res = await client.beta.messages.create({
    model: process.env.ANTHROPIC_MODEL ?? "claude-opus-5-5",
    max_tokens: 16000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    system: SYSTEM,
    output_config: { format: zodOutputFormat(InvoiceSchema) },
    messages: [
      {
        role: "user",
        content: [
          { type: "document", source: { type: "base64", media_type: "application/pdf", data: buf.toString("base64") } },
          { type: "text", text: "Extract this invoice." },
        ],
      },
    ],
  });
  if (res.stop_reason === "refusal") throw new Error("The AI provider declined to process this document.");
  if (res.stop_reason === "max_tokens") throw new Error("Invoice too long to extract in one pass.");
  const block = res.content.find((b) => b.type === "text");
  if (!block || block.type !== "text") throw new Error("Empty response from AI provider.");
  return InvoiceSchema.parse(JSON.parse(block.text));
}

// ---------- Heuristic fallback: regexes over the PDF text layer. No AI, digital PDFs only. ----------

const MONTHS = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ");

export function normalizeDate(raw: string | null): string | null {
  if (!raw) return null;
  const s = raw.trim();
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (m) return iso(+m[1], +m[2], +m[3]);
  m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})/);
  if (m) {
    const [a, b] = [+m[1], +m[2]];
    return a > 12 ? iso(+m[3], b, a) : iso(+m[3], a, b); // ambiguous a/b defaults to US month-first
  }
  m = s.match(/^(\d{1,2})\s+([a-z]{3})[a-z]*\.?,?\s+(\d{4})/i); // 14 Oct 2026
  if (m && MONTHS.includes(m[2].toLowerCase())) return iso(+m[3], MONTHS.indexOf(m[2].toLowerCase()) + 1, +m[1]);
  m = s.match(/^([a-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})/i); // Oct 14, 2026
  if (m && MONTHS.includes(m[1].toLowerCase())) return iso(+m[3], MONTHS.indexOf(m[1].toLowerCase()) + 1, +m[2]);
  return null;
}

function iso(y: number, mo: number, d: number) {
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

const num = (s: string | undefined) => (s === undefined ? null : Number(s.replace(/,/g, "")));
const AMT = String.raw`(?:[A-Z]{3}|[$€£])?\s*(-?[\d,]+\.\d{2})`;

export function parseInvoiceText(text: string): Invoice {
  const inv = emptyInvoice();
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const find = (re: RegExp) => text.match(re)?.[1]?.trim() ?? null;

  inv.supplierName = lines[0] ?? null;
  inv.supplierTaxId = find(/(?:tax id|vat (?:no|number)|ein|abn|gstin)\s*[:#]?\s*([\w-]+)/i);
  inv.invoiceNumber = find(/invoice\s*(?:no\.?|number|#)\s*[:#]?\s*([A-Z0-9][\w\-/]*)/i);
  inv.invoiceDate = normalizeDate(find(/invoice date\s*:?\s*([^\n]+)/i) ?? find(/\bdate\s*:?\s*([^\n]+)/i));
  inv.dueDate = normalizeDate(find(/due date\s*:?\s*([^\n]+)/i));
  inv.poNumber = find(/(?:po|purchase order)\s*(?:no\.?|number|#)?\s*:\s*([\w-]+)/i);
  inv.paymentTerms = find(/(?:payment )?terms\s*:\s*([^.\n]+)/i);
  inv.customerName = find(/bill(?:ed)? to\s*:?\s*([^\n]+)/i);
  inv.subtotal = num(text.match(new RegExp(String.raw`sub-?total\s*:?\s*` + AMT, "i"))?.[1]);
  inv.taxAmount = num(text.match(new RegExp(String.raw`(?:tax|vat|gst)[^\n\d(]*(?:\([\d.]+%\))?\s*:?\s*` + AMT, "i"))?.[1]);
  const totals = [...text.matchAll(new RegExp(String.raw`(?<!sub-?)(?:grand total|total due|amount due|total)\s*:?\s*` + AMT, "gi"))];
  inv.total = num(totals.at(-1)?.[1]);

  const code = text.match(/\b(USD|EUR|GBP|CAD|AUD|INR|JPY|CHF|NZD|SGD)\b/)?.[1];
  inv.currency = code ?? (text.includes("€") ? "EUR" : text.includes("£") ? "GBP" : text.includes("$") ? "USD" : null);

  // "Description  qty  unit price  amount" rows
  for (const l of lines) {
    const m = l.match(/^(.+?)\s+(\d+(?:\.\d+)?)\s+(-?[\d,]+\.\d{2})\s+(-?[\d,]+\.\d{2})$/);
    if (!m || /total|tax/i.test(m[1])) continue;
    const item: LineItem = {
      description: m[1], sku: null, quantity: +m[2], unit: null, unitPrice: num(m[3]),
      discount: null, taxRate: null, taxAmount: null, lineTotal: num(m[4]), sourcePage: null,
    };
    inv.lineItems.push(item);
  }

  // Regex guesses at these are unreliable; always ask for review.
  inv.uncertainFields = ["supplierName", "customerName"];
  if (!code) inv.uncertainFields.push("currency");
  return inv;
}

async function withHeuristics(buf: Buffer): Promise<Invoice> {
  const pdf = await getDocumentProxy(new Uint8Array(buf));
  const { text } = await extractText(pdf, { mergePages: true });
  if (text.replace(/\s/g, "").length < 20)
    throw new Error("No text layer found (scanned PDF). Scanned invoices need AI mode: set ANTHROPIC_API_KEY.");
  return parseInvoiceText(text);
}

import fs from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { extractText, getDocumentProxy } from "unpdf";
import * as z from "zod/v4";
import { assessQuality, MIN_TEXT_CHARS } from "./quality.ts";
import type { Quality } from "./quality-messages.ts";
import { dropInvalidPages, emptyInvoice, InvoiceSchema,type Invoice, type LineItem } from "./schema.ts";

export type Extractor = "claude" | "gemini" | "openrouter" | "heuristic";

const ENV_FILES = [".env", ".env.development", ".env.local", ".env.development.local"]; // Next.js order, last wins

/**
 * The project's own AI settings. Next.js lets a variable already set in the shell beat .env.local, so in
 * development a key, model or proxy exported by another tool would silently be used. Read only the project's env
 * files then; in production the host's environment is the configuration.
 */
export function aiConfig() {
  let env: Record<string, string | undefined> = process.env;
  if (process.env.NODE_ENV !== "production") {
    env = {};
    for (const f of ENV_FILES) {
      try { Object.assign(env, parseEnv(fs.readFileSync(path.join(process.cwd(), f), "utf8"))); } catch { /* file absent */ }
    }
  }
  const val = (k: string) => env[k]?.trim() || undefined;
  return {
    anthropicKey: val("ANTHROPIC_API_KEY"), anthropicModel: val("ANTHROPIC_MODEL") ?? "claude-opus-5-5",
    geminiKey: val("GEMINI_API_KEY"), geminiModel: val("GEMINI_MODEL") ?? "gemini-4-hydrogen",
    // The free OpenRouter model may log requests and train on them (see withOpenRouter), so in production it stays off
    // unless the host sets OPENROUTER_ALLOW_CUSTOMER_DATA=true.
    openrouterKey: process.env.NODE_ENV !== "production" || val("OPENROUTER_ALLOW_CUSTOMER_DATA") === "true" ? val("OPENROUTER_API_KEY") : undefined,
    openrouterModel: val("OPENROUTER_MODEL") ?? "nvidia/nemotron-3.5-super-vl:free",
  };
}

/**
 * Gemini, then OpenRouter, otherwise regex heuristics. EXTRACTOR=heuristic forces the last.
 * Claude is never selected, even with ANTHROPIC_API_KEY set: no paid AI APIs until first revenue.
 */
export function activeExtractor(): Extractor {
  if (process.env.EXTRACTOR === "heuristic") return "heuristic";
  const c = aiConfig();
  return c.geminiKey ? "gemini" : c.openrouterKey ? "openrouter" : "heuristic";
}

/** Supabase Storage bucket's hard per-object limit (20 MB = 20,971,520 bytes). */
export const STORAGE_MAX_MB = 20;
/** MAX_UPLOAD_MB as configured for the local backend; capped at the bucket limit (also when unset or invalid) on Supabase. */
export function uploadLimitMb(store = process.env.DATA_STORE, configured = process.env.MAX_UPLOAD_MB) {
  const mb = Number(configured ?? 20);
  return store === "supabase" && !(mb <= STORAGE_MAX_MB) ? STORAGE_MAX_MB : mb;
}
export const MAX_MB = uploadLimitMb();
export const MAX_PAGES = Number(process.env.MAX_PAGES ?? 50);
export const MAX_FILES = Number(process.env.MAX_FILES_PER_UPLOAD ?? 50);

/**
 * Checks real file contents, not the client-supplied MIME type, then screens document quality.
 * Returns page count and quality assessment, or a reason to reject the file.
 */
export async function inspectPdf(buf: Buffer): Promise<{ pages: number; quality: Quality } | { error: string }> {
  if (buf.length === 0) return { error: "File is empty" };
  if (buf.length > MAX_MB * 1024 * 1024) return { error: `File is larger than ${MAX_MB} MB` };
  if (!buf.subarray(0, 1024).toString("latin1").includes("%PDF-")) return { error: "Not a PDF file" };
  try {
    const pdf = await getDocumentProxy(new Uint8Array(buf));
    if (pdf.numPages === 0) return { error: "PDF has no pages" };
    if (pdf.numPages > MAX_PAGES) return { error: `PDF has ${pdf.numPages} pages; limit is ${MAX_PAGES}` };
    const assessed = await assessQuality(pdf, activeExtractor() === "heuristic");
    return "error" in assessed ? assessed : { pages: pdf.numPages, quality: assessed.quality };
  } catch (e) {
    const name = (e as Error).name;
    return { error: name === "PasswordException" ? "PDF is password-protected" : "PDF is corrupt or unreadable" };
  }
}

export async function extractInvoice(buf: Buffer): Promise<{ invoice: Invoice; extractor: Extractor }> {
  let extractor = activeExtractor();
  const run = { claude: withClaude, gemini: withGemini, openrouter: withOpenRouter, heuristic: withHeuristics };
  let invoice: Invoice;
  try {
    invoice = await run[extractor](buf);
  } catch (e) {
    // Only a Gemini outage (429, 5xx, network) moves on. Bad key, bad input and schema errors would fail the same way anywhere.
    if (extractor !== "gemini" || !aiConfig().openrouterKey || !isOutage(e)) throw e;
    console.warn(`[extract] gemini unavailable (${(e as { status?: number }).status ?? "network"}); falling back to openrouter`);
    extractor = "openrouter";
    invoice = await withOpenRouter(buf);
  }
  return { invoice: dropInvalidPages(invoice), extractor };
}

function isOutage(e: unknown) {
  const { status, transient } = e as { status?: number; transient?: boolean };
  return !!transient || status === 429 || (!!status && status >= 500 && status <= 504);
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
- List any field you are not confident about in uncertainFields.
- If any value you extracted is handwritten, also add "handwriting" to uncertainFields, and list each handwritten field.`;

async function withClaude(buf: Buffer): Promise<Invoice> {
  const { anthropicKey: apiKey, anthropicModel: model } = aiConfig();
  // An explicit apiKey stops the SDK falling back to ANTHROPIC_AUTH_TOKEN or a saved login profile;
  // a fixed baseURL ignores an inherited ANTHROPIC_BASE_URL proxy.
  const client = new Anthropic({ apiKey, baseURL: "https://api.anthropic.com", maxRetries: 3 }); // retries 429/5xx with backoff
  const res = await client.beta.messages.create({
    model,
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
  const u = res.usage;
  // Token counts only, never document contents.
  console.info(`[extract] model=${res.model} input_tokens=${u.input_tokens} output_tokens=${u.output_tokens} stop=${res.stop_reason}`);
  if (res.stop_reason === "refusal") throw new Error("The AI provider declined to process this document.");
  if (res.stop_reason === "max_tokens") throw new Error("Invoice too long to extract in one pass.");
  const block = res.content.find((b) => b.type === "text");
  if (!block || block.type !== "text") throw new Error("Empty response from AI provider.");
  return InvoiceSchema.parse(JSON.parse(block.text));
}

// ---------- Gemini (Interactions API over plain fetch; for testing before launch) ----------

const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/interactions";
const INVOICE_JSON_SCHEMA = z.toJSONSchema(InvoiceSchema); // nullable fields come out as ["string","null"], which Gemini accepts
delete INVOICE_JSON_SCHEMA.$schema;

type GeminiInteraction = {
  status?: string;
  steps?: { type: string; content?: { type: string; text?: string }[] }[];
  usage?: { total_input_tokens?: number; total_output_tokens?: number };
  error?: { message?: string };
};

async function withGemini(buf: Buffer): Promise<Invoice> {
  const { geminiKey, geminiModel: model } = aiConfig();
  const body = JSON.stringify({
    model,
    store: false, // don't keep invoices on Google's side
    system_instruction: SYSTEM,
    input: [
      { type: "document", data: buf.toString("base64"), mime_type: "application/pdf" },
      { type: "text", text: "Extract this invoice." },
    ],
    response_format: { type: "text", mime_type: "application/json", schema: INVOICE_JSON_SCHEMA },
  });

  let res: Response | null = null;
  const attempts = aiConfig().openrouterKey ? 1 : 3; // with a fallback configured, don't make the user wait out Gemini's retries
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 2000 * 3 ** attempt)); // 6s, 18s
    try {
      res = await fetch(GEMINI_URL, {
        method: "POST",
        headers: { "x-goog-api-key": geminiKey!, "Content-Type": "application/json", "Api-Revision": "2026-05-20" },
        body,
        signal: AbortSignal.timeout(5 * 60_000),
      });
    } catch {
      throw Object.assign(new Error("Couldn't reach the AI provider. Check the server's internet connection, then Reprocess."), { transient: true });
    }
    if (res.status !== 429 && res.status < 500) break; // retry only rate limits and server errors
  }

  const data = (await res!.json().catch(() => null)) as GeminiInteraction | null;
  if (!res!.ok) {
    const message = data?.error?.message ?? `Gemini API error ${res!.status}`;
    // Google reports a bad key as 400/403; report it as 401 so the pipeline shows the key message.
    throw Object.assign(new Error(message), { status: /api[ _-]?key/i.test(message) ? 401 : res!.status });
  }
  const u = data?.usage;
  // Token counts only, never document contents.
  console.info(`[extract] model=${model} input_tokens=${u?.total_input_tokens} output_tokens=${u?.total_output_tokens} status=${data?.status}`);
  if (data?.status && data.status !== "completed") throw new Error(`AI provider did not finish (status: ${data.status}). Reprocess to try again.`);
  const text = (data?.steps ?? [])
    .filter((s) => s.type === "model_output")
    .flatMap((s) => s.content ?? [])
    .map((c) => (c.type === "text" ? (c.text ?? "") : ""))
    .join("");
  if (!text) throw new Error("Empty response from AI provider.");
  return InvoiceSchema.parse(JSON.parse(text));
}

// ---------- OpenRouter (free Nemotron model; fallback after Gemini, for testing before launch) ----------
// PRIVACY: OpenRouter's free endpoint may log requests and use them to improve NVIDIA products. Use synthetic invoices
// only. It is off in production unless OPENROUTER_ALLOW_CUSTOMER_DATA=true, and the document page names the extractor.
// The PDF is sent as its own text layer (all pages, "--- Page N ---" markers), not as a file part: a file part lets
// OpenRouter pick its paid OCR engine, which would break the zero-cost rule. A PDF with any page lacking text is
// refused rather than sent partially.

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const OPENROUTER_MAX_CHARS = 150_000;

type OpenRouterReply = {
  choices?: { message?: { content?: string | null }; finish_reason?: string }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  error?: { code?: number | string };
};

async function withOpenRouter(buf: Buffer): Promise<Invoice> {
  const { openrouterKey, openrouterModel: model, geminiKey } = aiConfig();
  const { text: pages } = await extractText(await getDocumentProxy(new Uint8Array(buf)), { mergePages: false });
  const blank = pages.flatMap((t, i) => (t.replace(/\s/g, "").length < MIN_TEXT_CHARS ? [i + 1] : []));
  // Without Gemini, a retry would hit this same text-only model, so don't promise it will help.
  const later = geminiKey ? "Reprocess in a few minutes to retry the main provider." : "Scanned invoices need the main AI provider (set GEMINI_API_KEY), then Reprocess.";
  if (!pages.length || blank.length)
    throw new Error(`The fallback AI model reads only PDFs with a text layer, and this one has none on page ${blank.join(", ") || 1}. ${later}`);
  const text = pages.map((t, i) => `--- Page ${i + 1} ---\n${t}`).join("\n\n");
  if (text.length > OPENROUTER_MAX_CHARS) throw new Error(`Invoice too long for the fallback AI model. ${later}`);

  const body = JSON.stringify({
    model, temperature: 0, max_tokens: 8000,
    messages: [
      { role: "system", content: SYSTEM },
      { role: "user", content: `Extract this invoice. Reply with only a JSON object matching this JSON Schema:\n${JSON.stringify(INVOICE_JSON_SCHEMA)}\n\nInvoice text, page by page:\n${text}` },
    ],
    response_format: { type: "json_schema", json_schema: { name: "invoice", strict: true, schema: INVOICE_JSON_SCHEMA } },
  });

  let res!: Response;
  let data: OpenRouterReply | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 3000));
    try {
      res = await fetch(OPENROUTER_URL, {
        method: "POST",
        headers: { Authorization: `Bearer ${openrouterKey}`, "Content-Type": "application/json" },
        body,
        signal: AbortSignal.timeout(90_000),
      });
    } catch {
      throw Object.assign(new Error("Couldn't reach the AI provider. Check the server's internet connection, then Reprocess."), { transient: true });
    }
    data = (await res.json().catch(() => null)) as OpenRouterReply | null;
    if (res.status !== 429 && res.status < 500) break; // retry only rate limits and server errors
  }
  // Errors can also arrive as a 200 with an error body. Never echo the response body: it may repeat the request.
  if (!res.ok || data?.error) {
    const status = res.ok ? Number(data?.error?.code) || 502 : res.status;
    throw Object.assign(new Error(`OpenRouter API error ${status}`), { status });
  }
  const u = data?.usage;
  // Token counts only, never document contents.
  console.info(`[extract] model=${model} input_tokens=${u?.prompt_tokens} output_tokens=${u?.completion_tokens}`);
  const choice = data?.choices?.[0];
  if (choice?.finish_reason === "length") throw new Error("Invoice too long to extract in one pass.");
  const content = choice?.message?.content;
  if (!content) throw new Error("Empty response from AI provider.");
  // Free models sometimes wrap the JSON in a code fence or a sentence; take the outermost braces, then validate as usual.
  return InvoiceSchema.parse(JSON.parse(content.slice(content.indexOf("{"), content.lastIndexOf("}") + 1)));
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

/** "03/04/2026" could be 3 April or March 4: both parts are valid months and they differ. */
export function isAmbiguousDate(raw: string | null) {
  const m = raw?.trim().match(/^(\d{1,2})[/.-](\d{1,2})[/.-]\d{4}/);
  return !!m && +m[1] <= 12 && +m[2] <= 12 && m[1] !== m[2];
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
  const rawDate = find(/invoice date\s*:?\s*([^\n]+)/i) ?? find(/\bdate\s*:?\s*([^\n]+)/i);
  const rawDue = find(/due date\s*:?\s*([^\n]+)/i);
  inv.invoiceDate = normalizeDate(rawDate);
  inv.dueDate = normalizeDate(rawDue);
  inv.poNumber = find(/(?:po|purchase order)\s*(?:no\.?|number|#)?\s*:\s*([\w-]+)/i);
  inv.paymentTerms = find(/(?:payment )?terms\s*:\s*([^.\n]+)/i);
  inv.customerName = find(/bill(?:ed)? to\s*:?\s*([^\n]+)/i);
  inv.subtotal = num(text.match(new RegExp(String.raw`sub-?total\s*:?\s*` + AMT, "i"))?.[1]);
  inv.taxAmount = num(text.match(new RegExp(String.raw`(?:tax|vat|gst)[^\n\d(]*(?:\([\d.]+%\))?\s*:?\s*` + AMT, "i"))?.[1]);
  const totals = [...text.matchAll(new RegExp(String.raw`(?<!sub-?)(?:grand total|total due|amount due|total)\s*:?\s*` + AMT, "gi"))];
  inv.total = num(totals.at(-1)?.[1]);

  const codes = new Set([...text.matchAll(/\b(USD|EUR|GBP|CAD|AUD|INR|JPY|CHF|NZD|SGD)\b/g)].map((m) => m[1]));
  const code = codes.size === 1 ? [...codes][0] : undefined; // several different codes: don't guess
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
  if (isAmbiguousDate(rawDate)) inv.uncertainFields.push("invoiceDate");
  if (isAmbiguousDate(rawDue)) inv.uncertainFields.push("dueDate");
  return inv;
}

async function withHeuristics(buf: Buffer): Promise<Invoice> {
  const pdf = await getDocumentProxy(new Uint8Array(buf));
  const { text } = await extractText(pdf, { mergePages: true });
  if (text.replace(/\s/g, "").length < 20)
    throw new Error("No text layer found (scanned PDF). Scanned invoices need AI mode: set GEMINI_API_KEY.");
  return parseInvoiceText(text);
}

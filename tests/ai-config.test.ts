// AI extractor selection and the Gemini request/response contract (Gemini API stubbed; no network).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { activeExtractor, aiConfig, extractInvoice } from "../lib/extract.ts";
import { emptyInvoice } from "../lib/schema.ts";

const SAMPLE = fs.readFileSync("samples/sample-invoice.pdf");
const start = process.cwd();
const saved = { ...process.env };
const realFetch = globalThis.fetch;
afterEach(() => {
  process.chdir(start);
  process.env = { ...saved };
  globalThis.fetch = realFetch;
});

/** Run in a throwaway project folder holding only these env files, in development mode. */
function project(files: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-config-"));
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
  process.chdir(dir);
  Object.assign(process.env, { NODE_ENV: "development" });
  delete process.env.EXTRACTOR;
}

test("development ignores inherited AI variables and reads only the project's env files", () => {
  Object.assign(process.env, { ANTHROPIC_API_KEY: "inherited", GEMINI_API_KEY: "inherited", GEMINI_MODEL: "auto" });
  project({});
  assert.equal(aiConfig().geminiKey, undefined);
  assert.equal(aiConfig().geminiModel, "gemini-4-hydrogen");
  assert.equal(activeExtractor(), "heuristic");

  project({ ".env": "GEMINI_MODEL=from-env\n", ".env.local": "GEMINI_API_KEY=project-key\n" });
  assert.equal(aiConfig().geminiKey, "project-key");
  assert.equal(aiConfig().geminiModel, "from-env");
  assert.ok(!("anthropicKey" in aiConfig()), "no Anthropic setting is read at all");
});

test("provider priority: Gemini, then OpenRouter, then heuristics; Anthropic is never selected", () => {
  project({ ".env.local": "ANTHROPIC_API_KEY=a-key\nGEMINI_API_KEY=g-key\nOPENROUTER_API_KEY=o-key\n" });
  assert.equal(activeExtractor(), "gemini");
  project({ ".env.local": "ANTHROPIC_API_KEY=a-key\nGEMINI_API_KEY=g-key\n" });
  assert.equal(activeExtractor(), "gemini");
  project({ ".env.local": "ANTHROPIC_API_KEY=a-key\nOPENROUTER_API_KEY=o-key\n" });
  assert.equal(activeExtractor(), "openrouter");
  project({ ".env.local": "ANTHROPIC_API_KEY=a-key\n" });
  assert.equal(activeExtractor(), "heuristic");
  project({ ".env.local": "GEMINI_API_KEY=g-key\n" });
  process.env.EXTRACTOR = "heuristic";
  assert.equal(activeExtractor(), "heuristic");
});

test("production uses the host environment", () => {
  process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), "ai-config-")));
  fs.writeFileSync(".env.local", "GEMINI_API_KEY=ignored\n");
  Object.assign(process.env, { NODE_ENV: "production", GEMINI_API_KEY: "host-key" });
  delete process.env.GEMINI_MODEL;
  delete process.env.GEMINI_PAID_TIER;
  assert.equal(aiConfig().geminiKey, undefined, "the free tier may train on invoices: off in production");
  process.env.GEMINI_PAID_TIER = "true";
  assert.equal(aiConfig().geminiKey, "host-key");
  assert.equal(aiConfig().geminiModel, "gemini-4-hydrogen");
});

test("a Gemini timeout is a transient, user-safe error and moves on to the fallback", async () => {
  project({ ".env.local": "GEMINI_API_KEY=g-key\nOPENROUTER_API_KEY=o-key\n" });
  const hosts: string[] = [];
  globalThis.fetch = (async (url: string) => {
    hosts.push(new URL(url).host);
    throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
  }) as typeof fetch;
  await assert.rejects(extractInvoice(SAMPLE), (e: Error & { transient?: boolean }) => e.transient === true && /took too long/.test(e.message));
  assert.deepEqual(hosts, ["generativelanguage.googleapis.com", "openrouter.ai"], "one Gemini attempt, then the fallback; no retry loop");

  project({ ".env.local": "GEMINI_API_KEY=g-key\n" });
  hosts.length = 0;
  await assert.rejects(extractInvoice(SAMPLE), (e: Error) => /took too long/.test(e.message));
  assert.deepEqual(hosts, ["generativelanguage.googleapis.com"], "a timeout is not retried");
});

test("Gemini request sends the PDF with the invoice schema, unstored, and parses the reply", async () => {
  project({ ".env.local": "GEMINI_API_KEY=g-key\n" });
  const reply = { ...emptyInvoice(), supplierName: "Northwind Office Supply LLC", invoiceNumber: "INV-2026-0142", total: 802.13 };
  type Body = {
    model: string; store: boolean; input: { data: string; mime_type: string }[];
    response_format: { mime_type: string; schema: { $schema?: string; properties: { total: { type: unknown } } } };
  };
  let sent: { url: string; headers: Record<string, string>; body: Body } | null = null;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    sent = { url, headers: init.headers as Record<string, string>, body: JSON.parse(init.body as string) };
    return Response.json({
      status: "completed",
      steps: [{ type: "model_output", content: [{ type: "text", text: JSON.stringify(reply) }] }],
      usage: { total_input_tokens: 1000, total_output_tokens: 200 },
    });
  }) as typeof fetch;

  const { invoice, extractor } = await extractInvoice(SAMPLE);
  assert.equal(extractor, "gemini");
  assert.equal(invoice.invoiceNumber, "INV-2026-0142");
  assert.equal(invoice.total, 802.13);

  assert.equal(sent!.url, "https://generativelanguage.googleapis.com/v1beta/interactions");
  assert.equal(sent!.headers["x-goog-api-key"], "g-key");
  assert.equal(sent!.body.model, "gemini-4-hydrogen");
  assert.equal(sent!.body.store, false);
  assert.equal(sent!.body.input[0].mime_type, "application/pdf");
  assert.equal(Buffer.from(sent!.body.input[0].data, "base64").equals(SAMPLE), true);
  assert.equal(sent!.body.response_format.mime_type, "application/json");
  assert.equal(sent!.body.response_format.schema.$schema, undefined);
  assert.deepEqual(sent!.body.response_format.schema.properties.total.type, ["number", "null"]);
});

test("Gemini bad-key errors surface as 401; malformed replies fail validation", async () => {
  project({ ".env.local": "GEMINI_API_KEY=bad\n" });
  globalThis.fetch = (async () => Response.json({ error: { message: "API key not valid. Please pass a valid API key." } }, { status: 400 })) as typeof fetch;
  await assert.rejects(extractInvoice(SAMPLE), (e: Error & { status?: number }) => e.status === 401);

  globalThis.fetch = (async () => Response.json({ steps: [{ type: "model_output", content: [{ type: "text", text: '{"total":"lots"}' }] }] })) as typeof fetch;
  await assert.rejects(extractInvoice(SAMPLE), (e: Error) => e.name === "ZodError");
});

test("extractor page numbers: positive whole pages kept, anything else becomes unknown (null), never page 1", async () => {
  project({ ".env.local": "GEMINI_API_KEY=g-key\n" });
  const line = { description: "x", sku: null, quantity: 1, unit: null, unitPrice: 1, discount: null, taxRate: null, taxAmount: null, lineTotal: 1 };
  const pages = [1, 3, 0, -2, 1.5, null];
  const reply = (lineItems: unknown[]) => (async () => Response.json({
    status: "completed", steps: [{ type: "model_output", content: [{ type: "text", text: JSON.stringify({ ...emptyInvoice(), total: 1, lineItems }) }] }],
  })) as typeof fetch;

  globalThis.fetch = reply(pages.map((sourcePage) => ({ ...line, sourcePage })));
  const { invoice } = await extractInvoice(SAMPLE);
  assert.deepEqual(invoice.lineItems.map((l) => l.sourcePage), [1, 3, null, null, null, null]);
  assert.deepEqual(invoice.lineItems[2], { ...line, sourcePage: null, hsnCode: null }, "only the page changes");

  // A line with no sourcePage key at all breaks the output contract: the extraction fails and nothing is stored.
  globalThis.fetch = reply([line]);
  await assert.rejects(extractInvoice(SAMPLE), (e: Error) => e.name === "ZodError");
});

test("a discount the AI copied with its minus sign is stored positive; a credit note keeps its signs", async () => {
  project({ ".env.local": "GEMINI_API_KEY=g-key\n" });
  const reply = (over: object) => (async () => Response.json({
    status: "completed", steps: [{ type: "model_output", content: [{ type: "text", text: JSON.stringify({ ...emptyInvoice(), ...over }) }] }],
  })) as typeof fetch;
  globalThis.fetch = reply({ subtotal: 575, discount: -57.5 });
  assert.equal((await extractInvoice(SAMPLE)).invoice.discount, 57.5);
  globalThis.fetch = reply({ subtotal: -575, discount: -57.5 });
  assert.equal((await extractInvoice(SAMPLE)).invoice.discount, -57.5);
});

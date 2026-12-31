// AI extractor selection and the OpenAI request/response contract (API stubbed; no network).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, mock, test } from "node:test";
import { pdfPath, savePdf } from "../lib/db.ts";
import { activeExtractor, aiConfig, extractInvoice, retryAfterSeconds } from "../lib/extract.ts";
import { processDocument } from "../lib/pipeline.ts";
import { emptyInvoice, type Doc } from "../lib/schema.ts";
import { mutateStore, readStore } from "./store.ts";

const SAMPLE = fs.readFileSync("samples/sample-invoice.pdf");
const start = process.cwd();
const saved = { ...process.env };
const realFetch = globalThis.fetch;
afterEach(() => {
  process.chdir(start);
  process.env = { ...saved };
  globalThis.fetch = realFetch;
  mock.reset(); // restores methods and real timers
});

/** Run in a throwaway project folder holding only these env files, in development mode. */
function project(files: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-config-"));
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
  process.chdir(dir);
  Object.assign(process.env, { NODE_ENV: "development" });
  delete process.env.EXTRACTOR;
}
const KEYED = { ".env.local": "OPENAI_API_KEY=test-key\n" };

const good = { ...emptyInvoice(), supplierName: "Northwind Office Supply LLC", invoiceNumber: "INV-2026-0142", total: 802.13 };
const reply = (value: unknown = good) => Response.json({
  status: "completed",
  output: [{ type: "reasoning" }, { type: "message", content: [{ type: "output_text", text: typeof value === "string" ? value : JSON.stringify(value) }] }],
  usage: { input_tokens: 1000, output_tokens: 200 },
});
const fail = (status: number, message = "x", headers: Record<string, string> = {}) => Response.json({ error: { message } }, { status, headers });

function stub(answer: () => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return answer();
  }) as typeof fetch;
  return calls;
}
type Rejection = Error & { status?: number; retryAfterSeconds?: number; transient?: boolean };

test("development ignores inherited AI variables and reads only the project's env files", () => {
  Object.assign(process.env, { OPENAI_API_KEY: "inherited", OPENAI_MODEL: "auto" });
  project({});
  assert.deepEqual(aiConfig(), { openaiKey: undefined, openaiModel: "gpt-6-luna" });
  assert.equal(activeExtractor(), "heuristic");

  project({ ".env": "OPENAI_MODEL=from-env\n", ".env.local": "OPENAI_API_KEY=project-key\n" });
  assert.deepEqual(aiConfig(), { openaiKey: "project-key", openaiModel: "from-env" });
});

test("only an OpenAI key turns the AI on; other providers' keys do nothing; EXTRACTOR=heuristic turns it off", () => {
  project({ ".env.local": "GEMINI_API_KEY=g\nOPENROUTER_API_KEY=o\nANTHROPIC_API_KEY=a\n" });
  assert.equal(activeExtractor(), "heuristic");
  project(KEYED);
  assert.equal(activeExtractor(), "openai");
  process.env.EXTRACTOR = "heuristic";
  assert.equal(activeExtractor(), "heuristic");
});

test("the request sends the PDF with a strict schema, unstored, and parses the reply", async () => {
  project(KEYED);
  const calls = stub(() => reply());
  const { invoice, extractor } = await extractInvoice(SAMPLE);
  assert.equal(extractor, "openai");
  assert.equal(invoice.total, 802.13);
  assert.equal(calls[0].url, "https://api.openai.com/v1/responses");
  assert.equal((calls[0].init.headers as Record<string, string>).Authorization, "Bearer test-key");
  assert.ok(calls[0].init.signal, "has a timeout");
  const body = JSON.parse(calls[0].init.body as string);
  assert.equal(body.model, "gpt-6-luna");
  assert.equal(body.store, false);
  assert.equal(Buffer.from(body.input[0].content[0].file_data.split(",")[1], "base64").equals(SAMPLE), true);
  assert.equal(body.text.format.strict, true);
  assert.deepEqual(body.text.format.schema.properties.total.type, ["number", "null"]);
  assert.ok(!/"default"|\$schema/.test(JSON.stringify(body.text)));
});

test("bad replies and bad keys fail without a retry", async () => {
  project(KEYED);
  for (const status of [400, 401, 403]) {
    const calls = stub(() => fail(status));
    await assert.rejects(extractInvoice(SAMPLE), (e: Rejection) => e.status === status);
    assert.equal(calls.length, 1);
  }
  stub(() => reply('{"total":"lots"}'));
  await assert.rejects(extractInvoice(SAMPLE), (e: Error) => e.name === "ZodError");
  stub(() => reply(""));
  await assert.rejects(extractInvoice(SAMPLE), /Empty response/);
  stub(() => Response.json({ status: "incomplete" }));
  await assert.rejects(extractInvoice(SAMPLE), /did not finish/);
});

test("a 429 is thrown at once with the provider's Retry-After, or with no delay when it gives none", async () => {
  project(KEYED);
  const calls = stub(() => fail(429, "quota", { "retry-after": "37" }));
  await assert.rejects(extractInvoice(SAMPLE), (e: Rejection) => e.status === 429 && e.retryAfterSeconds === 37);
  assert.equal(calls.length, 1, "no local retry");
  stub(() => fail(429));
  await assert.rejects(extractInvoice(SAMPLE), (e: Rejection) => e.status === 429 && e.retryAfterSeconds === undefined);
});

test("a server error is retried", async () => {
  project(KEYED);
  let n = 0;
  stub(() => (++n === 1 ? fail(503) : reply()));
  mock.timers.enable({ apis: ["setTimeout"] });
  const run = extractInvoice(SAMPLE);
  for (let i = 0; i < 20 && n < 2; i++) { await new Promise((r) => setImmediate(r)); mock.timers.tick(6000); }
  assert.equal((await run).extractor, "openai");
  assert.equal(n, 2);
});

test("a timeout is a transient, user-safe error and is not retried", async () => {
  project(KEYED);
  const calls = stub(() => { throw new DOMException("aborted due to timeout", "TimeoutError"); });
  await assert.rejects(extractInvoice(SAMPLE), (e: Rejection) => e.transient === true && /took too long/.test(e.message));
  assert.equal(calls.length, 1);
});

test("an abort (lost lease) cancels the in-flight request; an already-aborted signal calls nothing", async () => {
  project(KEYED);
  const lost = new Error("lease lost");
  const none = stub(() => reply());
  await assert.rejects(extractInvoice(SAMPLE, AbortSignal.abort(lost)), (e) => e === lost);
  assert.equal(none.length, 0);

  const ac = new AbortController();
  globalThis.fetch = (async (_: string, init: RequestInit) => new Promise<Response>((_res, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)))) as typeof fetch;
  const run = extractInvoice(SAMPLE, ac.signal);
  await new Promise((r) => setTimeout(r, 10));
  ac.abort(lost);
  await assert.rejects(run, (e) => e === lost);
});

test("extractor page numbers: positive whole pages kept, anything else becomes unknown (null), never page 1", async () => {
  project(KEYED);
  const line = { description: "x", sku: null, quantity: 1, unit: null, unitPrice: 1, discount: null, taxRate: null, taxAmount: null, lineTotal: 1 };
  stub(() => reply({ ...good, lineItems: [1, 3, 0, -2, 1.5, null].map((sourcePage) => ({ ...line, sourcePage })) }));
  const { invoice } = await extractInvoice(SAMPLE);
  assert.deepEqual(invoice.lineItems.map((l) => l.sourcePage), [1, 3, null, null, null, null]);
  assert.deepEqual(invoice.lineItems[2], { ...line, sourcePage: null, hsnCode: null }, "only the page changes");

  // A line with no sourcePage key at all breaks the output contract: the extraction fails and nothing is stored.
  stub(() => reply({ ...good, lineItems: [line] }));
  await assert.rejects(extractInvoice(SAMPLE), (e: Error) => e.name === "ZodError");
});

test("a discount the AI copied with its minus sign is stored positive; a credit note keeps its signs", async () => {
  project(KEYED);
  stub(() => reply({ ...good, subtotal: 575, discount: -57.5 }));
  assert.equal((await extractInvoice(SAMPLE)).invoice.discount, 57.5);
  stub(() => reply({ ...good, subtotal: -575, discount: -57.5 }));
  assert.equal((await extractInvoice(SAMPLE)).invoice.discount, -57.5);
});

test("a failed document keeps its PDF, can be reprocessed, and logs carry no key or invoice data", async () => {
  project(KEYED);
  const lines: string[] = [];
  for (const m of ["info", "warn", "error", "log"] as const) mock.method(console, m, (...a: unknown[]) => void lines.push(a.map(String).join(" ")));
  const at = new Date().toISOString();
  const d: Doc = { id: randomUUID(), userId: "u1", fileName: "a.pdf", size: 1, pages: 1, status: "queued", extractor: null, error: null, invoice: null, issues: [], createdAt: at, updatedAt: at };
  savePdf(d.id, SAMPLE);
  mutateStore((db) => void db.documents.push(d));
  const get = () => readStore().documents.find((x) => x.id === d.id)!;

  stub(() => fail(400, "bad request"));
  await processDocument("u1", d.id);
  assert.equal(get().status, "failed");
  assert.ok(get().error);
  assert.equal(fs.existsSync(pdfPath(d.id)), true);

  stub(() => reply());
  await processDocument("u1", d.id);
  assert.deepEqual([get().status, get().extractor], ["needs_review", "openai"]);
  for (const secret of ["test-key", "Northwind", "INV-2026-0142", "Extract this invoice"]) assert.ok(!lines.join("\n").includes(secret), `log leaks ${secret}`);
});

test("retryAfterSeconds: seconds or an HTTP date; nothing when absent, zero, past or unparseable", () => {
  const h = (v?: string) => ({ headers: new Headers(v ? { "retry-after": v } : {}) });
  assert.equal(retryAfterSeconds(h("30")), 30);
  assert.equal(retryAfterSeconds(h("1.2")), 2);
  assert.equal(retryAfterSeconds(h(new Date(1_000_000 + 90_000).toUTCString()), 1_000_000), 90);
  for (const bad of [undefined, "0", "soon", new Date(0).toUTCString()]) assert.equal(retryAfterSeconds(h(bad), 1_000_000), undefined, String(bad));
});

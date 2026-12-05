// Gemini -> OpenRouter fallback. Every provider reply is a stub; tests/setup.mjs blocks real network access.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, mock, test } from "node:test";
import { pdfPath, savePdf } from "../lib/db.ts";
import { activeExtractor, aiConfig, extractInvoice, retryAfterSeconds } from "../lib/extract.ts";
import { processDocument } from "../lib/pipeline.ts";
import { isRateLimit } from "../lib/worker.ts";
import { emptyInvoice, type Doc } from "../lib/schema.ts";
import { mutateStore, readStore } from "./store.ts";
import { buildPdf } from "./synthetic-pdf.ts";

const SAMPLE = fs.readFileSync("samples/sample-invoice.pdf");
const start = process.cwd();
const saved = { ...process.env };
const realFetch = globalThis.fetch;
const GEMINI = "generativelanguage.googleapis.com";
const OPENROUTER = "openrouter.ai";
const KEY = "or-secret-key-123";
afterEach(() => {
  process.chdir(start);
  process.env = { ...saved };
  globalThis.fetch = realFetch;
  mock.restoreAll();
});

function project(env: string) {
  process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), "or-")));
  fs.writeFileSync(".env.local", env);
  Object.assign(process.env, { NODE_ENV: "development" });
  delete process.env.EXTRACTOR;
}
const BOTH = `GEMINI_API_KEY=g-key\nOPENROUTER_API_KEY=${KEY}\n`;

const invoice = { ...emptyInvoice(), supplierName: "Northwind Office Supply LLC", invoiceNumber: "INV-2026-0142", total: 802.13 };
const geminiOk = () => Response.json({ status: "completed", steps: [{ type: "model_output", content: [{ type: "text", text: JSON.stringify(invoice) }] }] });
const orOk = (content: string = JSON.stringify(invoice)) => Response.json({ choices: [{ message: { content }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 7 } });

/** Routes fetch by host, records the hosts called, and lets each test pick the reply per provider. */
function providers(gemini: () => Response | Promise<Response>, openrouter: (init: RequestInit) => Response | Promise<Response> = () => orOk()) {
  const calls: { host: string; init: RequestInit }[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const host = new URL(url).host;
    calls.push({ host, init });
    return host === GEMINI ? gemini() : openrouter(init);
  }) as typeof fetch;
  return calls;
}
const hosts = (calls: { host: string }[]) => calls.map((c) => c.host);

test("Gemini success never calls OpenRouter", async () => {
  project(BOTH);
  const calls = providers(geminiOk);
  const r = await extractInvoice(SAMPLE);
  assert.equal(r.extractor, "gemini");
  assert.deepEqual(hosts(calls), [GEMINI]);
});

for (const status of [503, 429, 500, 502, 504]) {
  test(`Gemini ${status} falls back to OpenRouter, once, with no Gemini retry wait`, async () => {
    project(BOTH);
    const calls = providers(() => Response.json({ error: { message: "busy" } }, { status }));
    const r = await extractInvoice(SAMPLE);
    assert.equal(r.extractor, "openrouter");
    assert.equal(r.invoice.invoiceNumber, "INV-2026-0142");
    assert.deepEqual(hosts(calls), [GEMINI, OPENROUTER]);
  });
}

test("Gemini network failure falls back to OpenRouter", async () => {
  project(BOTH);
  const calls = providers(() => { throw new TypeError("fetch failed"); });
  assert.equal((await extractInvoice(SAMPLE)).extractor, "openrouter");
  assert.deepEqual(hosts(calls), [GEMINI, OPENROUTER]);
});

test("Gemini bad key, permission and invalid-input errors do not fall back", async () => {
  project(BOTH);
  for (const [status, message] of [[400, "API key not valid."], [403, "Billing is not enabled"], [400, "The document has no pages"]] as const) {
    const calls = providers(() => Response.json({ error: { message } }, { status }));
    await assert.rejects(extractInvoice(SAMPLE), (e: Error & { status?: number }) => e.status === (/api key/i.test(message) ? 401 : status));
    assert.deepEqual(hosts(calls), [GEMINI]);
  }
});

test("a Gemini reply that fails schema validation does not fall back", async () => {
  project(BOTH);
  const calls = providers(() => Response.json({ steps: [{ type: "model_output", content: [{ type: "text", text: '{"total":"lots"}' }] }] }));
  await assert.rejects(extractInvoice(SAMPLE), (e: Error) => e.name === "ZodError");
  assert.deepEqual(hosts(calls), [GEMINI]);
});

test("OpenRouter request: chat completions, bearer key, the PDF's full text with page markers, schema, limits", async () => {
  project(`OPENROUTER_API_KEY=${KEY}\n`);
  const calls = providers(geminiOk);
  await extractInvoice(SAMPLE);
  const { init } = calls[0];
  assert.equal((init.headers as Record<string, string>).Authorization, `Bearer ${KEY}`);
  const body = JSON.parse(init.body as string);
  assert.equal(body.model, "nvidia/nemotron-3.5-super-vl:free");
  assert.equal(body.max_tokens, 8000);
  assert.equal(body.response_format.type, "json_schema");
  assert.equal(body.response_format.json_schema.schema.$schema, undefined);
  assert.match(body.messages[1].content, /--- Page 1 ---/);
  assert.match(body.messages[1].content, /INV-2026-0142/);
  assert.ok(init.signal, "has a timeout");
});

test("OpenRouter tolerates a code-fenced reply, and its output is validated like any other", async () => {
  project(`OPENROUTER_API_KEY=${KEY}\n`);
  providers(geminiOk, () => orOk("```json\n" + JSON.stringify(invoice) + "\n```"));
  assert.equal((await extractInvoice(SAMPLE)).invoice.total, 802.13);

  for (const bad of ["not json at all", '{"total":"lots"}', '{"total": 1', ""]) {
    providers(geminiOk, () => orOk(bad));
    await assert.rejects(extractInvoice(SAMPLE), (e: Error) => ["SyntaxError", "ZodError", "Error"].includes(e.name));
  }
  providers(geminiOk, () => Response.json({ choices: [{ message: { content: "{" }, finish_reason: "length" }] }));
  await assert.rejects(extractInvoice(SAMPLE), /too long/);
});

test("a PDF with a page that has no text is refused, never sent partially", async () => {
  project(`OPENROUTER_API_KEY=${KEY}\n`);
  const calls = providers(geminiOk);
  const mixed = buildPdf([{ text: ["Invoice INV-1", "Total due 10.00", "Synthetic test invoice"] }, { text: [] }]);
  await assert.rejects(extractInvoice(mixed), /page 2/);
  assert.deepEqual(calls, []);
});

test("a missing OpenRouter key leaves Gemini behaviour unchanged", async () => {
  project("GEMINI_API_KEY=g-key\n");
  const calls = providers(geminiOk);
  assert.equal((await extractInvoice(SAMPLE)).extractor, "gemini");
  assert.deepEqual(hosts(calls), [GEMINI]);
  const down = providers(() => Response.json({}, { status: 400 }));
  await assert.rejects(extractInvoice(SAMPLE));
  assert.deepEqual(hosts(down), [GEMINI]);
});

test("OpenRouter is the primary AI when Gemini has no key", async () => {
  project(`OPENROUTER_API_KEY=${KEY}\nOPENROUTER_MODEL=other/model:free\n`);
  const calls = providers(geminiOk);
  assert.equal((await extractInvoice(SAMPLE)).extractor, "openrouter");
  assert.deepEqual(hosts(calls), [OPENROUTER]);
  assert.equal(JSON.parse(calls[0].init.body as string).model, "other/model:free");
});

test("an Anthropic key never takes priority and api.anthropic.com is never called", async () => {
  project(`ANTHROPIC_API_KEY=a-key\n${BOTH}`);
  let calls = providers(geminiOk);
  assert.equal((await extractInvoice(SAMPLE)).extractor, "gemini");
  assert.deepEqual(hosts(calls), [GEMINI]);

  calls = providers(() => Response.json({}, { status: 503 }));
  assert.equal((await extractInvoice(SAMPLE)).extractor, "openrouter");
  assert.deepEqual(hosts(calls), [GEMINI, OPENROUTER]);

  project(`ANTHROPIC_API_KEY=a-key\nOPENROUTER_API_KEY=${KEY}\n`);
  calls = providers(geminiOk);
  assert.equal((await extractInvoice(SAMPLE)).extractor, "openrouter");
  assert.deepEqual(hosts(calls), [OPENROUTER]);

  project("ANTHROPIC_API_KEY=a-key\n");
  calls = providers(geminiOk);
  assert.equal((await extractInvoice(SAMPLE)).extractor, "heuristic");
  assert.deepEqual(calls, []);
});

test("in production OpenRouter refuses free models and forbids data collection", async () => {
  process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), "or-")));
  Object.assign(process.env, { NODE_ENV: "production", OPENROUTER_API_KEY: KEY, GEMINI_API_KEY: "g", GEMINI_PAID_TIER: "true" });
  delete process.env.EXTRACTOR;
  delete process.env.OPENROUTER_MODEL;
  assert.equal(aiConfig().openrouterKey, undefined, "the default model is :free");
  delete process.env.GEMINI_API_KEY;
  assert.equal(activeExtractor(), "heuristic");
  process.env.GEMINI_API_KEY = "g";
  process.env.OPENROUTER_MODEL = "vendor/paid-model";
  const bodies: unknown[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    if (new URL(url).host === OPENROUTER) bodies.push(JSON.parse(String(init.body)));
    return Response.json({}, { status: 503 });
  }) as typeof fetch;
  await assert.rejects(extractInvoice(SAMPLE));
  assert.ok(bodies.length);
  for (const b of bodies) assert.deepEqual((b as { provider?: unknown }).provider, { data_collection: "deny" });
});

// ---- through the pipeline ----

function add(pdf: Buffer = SAMPLE): Doc {
  const at = new Date().toISOString();
  const d: Doc = { id: randomUUID(), userId: "u1", fileName: "a.pdf", size: 1, pages: 1, status: "queued", extractor: null, error: null, invoice: null, issues: [], createdAt: at, updatedAt: at };
  savePdf(d.id, pdf);
  mutateStore((db) => void db.documents.push(d));
  return d;
}
const get = (id: string) => readStore().documents.find((d) => d.id === id)!;

test("the document records the provider that actually extracted it", async () => {
  project(BOTH);
  providers(() => Response.json({}, { status: 503 }));
  const d = add();
  await processDocument("u1", d.id);
  assert.equal(get(d.id).status, "needs_review");
  assert.equal(get(d.id).extractor, "openrouter");

  providers(geminiOk);
  const g = add();
  await processDocument("u1", g.id);
  assert.equal(get(g.id).extractor, "gemini");
});

test("when both providers fail the document is marked failed, keeps its PDF, and can be reprocessed", async () => {
  project(BOTH);
  providers(() => Response.json({}, { status: 503 }), () => Response.json({ error: { message: "nope" } }, { status: 402 }));
  const d = add();
  await processDocument("u1", d.id);
  assert.equal(get(d.id).status, "failed");
  assert.ok(get(d.id).error);
  assert.equal(get(d.id).invoice, null);
  assert.equal(fs.existsSync(pdfPath(d.id)), true);

  providers(geminiOk); // later, Gemini is back
  await processDocument("u1", d.id);
  assert.equal(get(d.id).status, "needs_review");
  assert.equal(get(d.id).extractor, "gemini");
});

test("a scanned PDF on the fallback fails with a useful message, sends nothing, keeps its PDF and can be reprocessed", async () => {
  const scanned = buildPdf([{ text: [] }]);
  project(BOTH);
  let calls = providers(() => Response.json({}, { status: 503 }));
  const d = add(scanned);
  await processDocument("u1", d.id);
  assert.equal(get(d.id).status, "failed");
  assert.match(get(d.id).error!, /text layer.*retry the main provider/);
  assert.deepEqual(hosts(calls), [GEMINI], "nothing reaches OpenRouter");
  assert.equal(fs.existsSync(pdfPath(d.id)), true);

  calls = providers(geminiOk); // Gemini is back
  await processDocument("u1", d.id);
  assert.equal(get(d.id).status, "needs_review");
  assert.equal(get(d.id).extractor, "gemini");

  project(`OPENROUTER_API_KEY=${KEY}\n`); // no Gemini: don't promise a retry will help
  calls = providers(geminiOk);
  await assert.rejects(extractInvoice(scanned), /set GEMINI_API_KEY/);
  assert.deepEqual(calls, []);
});

test("logs carry no key, prompt or invoice data", async () => {
  project(BOTH);
  const lines: string[] = [];
  for (const m of ["info", "warn", "error", "log"] as const) mock.method(console, m, (...a: unknown[]) => void lines.push(a.map(String).join(" ")));
  providers(() => Response.json({ error: { message: "busy Northwind" } }, { status: 503 }));
  await extractInvoice(SAMPLE);
  providers(() => Response.json({}, { status: 503 }), () => Response.json({ error: { message: "echo Northwind INV-2026-0142" } }, { status: 500 }));
  const d = add();
  await processDocument("u1", d.id);
  const all = lines.join("\n");
  assert.ok(all.includes("falling back to openrouter"));
  for (const secret of [KEY, "g-key", "Northwind", "INV-2026-0142", "Extract this invoice"]) assert.ok(!all.includes(secret), `log leaks ${secret}`);
});

// ---------- cancellation (the worker lost its lease) ----------

const LOST = new Error("lease lost");

test("an abort during the Gemini call never starts the OpenRouter fallback", async () => {
  project(BOTH);
  const ac = new AbortController();
  const calls = providers(() => {
    ac.abort(LOST); // the lease is lost while Gemini answers 503
    return Response.json({}, { status: 503 });
  });
  await assert.rejects(extractInvoice(SAMPLE, ac.signal), (e) => e === LOST);
  assert.deepEqual(hosts(calls), [GEMINI]);
});

test("an abort cancels the in-flight provider request on our side and is not treated as an outage", async () => {
  project(BOTH);
  const ac = new AbortController();
  let seen: AbortSignal | undefined;
  const calls: string[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push(new URL(url).host);
    seen = init.signal!;
    return new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)));
  }) as typeof fetch;
  const run = extractInvoice(SAMPLE, ac.signal);
  await new Promise((r) => setTimeout(r, 10));
  ac.abort(LOST);
  await assert.rejects(run, (e) => e === LOST);
  assert.equal(seen?.aborted, true);
  assert.deepEqual(calls, [GEMINI], "no fallback, no retry");
});

test("an already-aborted signal calls no provider at all", async () => {
  project(BOTH);
  const calls = providers(geminiOk);
  await assert.rejects(extractInvoice(SAMPLE, AbortSignal.abort(LOST)), (e) => e === LOST);
  assert.deepEqual(calls, []);
});

// ---------- provider rate limits: no local wait, the provider's own Retry-After is passed on ----------

test("Gemini 429 without a fallback is thrown at once (no 6 s / 18 s wait holding a worker) with the provider's Retry-After", async () => {
  project("GEMINI_API_KEY=g-key\n");
  const calls = providers(() => Response.json({ error: { message: "quota" } }, { status: 429, headers: { "retry-after": "37" } }));
  const t0 = Date.now();
  await assert.rejects(extractInvoice(SAMPLE), (e: { status?: number; retryAfterSeconds?: number }) => e.status === 429 && e.retryAfterSeconds === 37);
  assert.deepEqual(hosts(calls), [GEMINI], "one request, no local retry");
  assert.ok(Date.now() - t0 < 2000, "no backoff sleep");
});

test("Gemini 429 with only a RetryInfo body, or nothing, gives that delay or none (no invented value)", async () => {
  project("GEMINI_API_KEY=g-key\n");
  providers(() => Response.json({ error: { message: "quota", details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "12.5s" }] } }, { status: 429 }));
  await assert.rejects(extractInvoice(SAMPLE), (e: { retryAfterSeconds?: number }) => e.retryAfterSeconds === 13);
  providers(() => Response.json({ error: { message: "quota" } }, { status: 429 }));
  await assert.rejects(extractInvoice(SAMPLE), (e: { status?: number; retryAfterSeconds?: number }) => e.status === 429 && e.retryAfterSeconds === undefined);
});

const caught = (p: Promise<unknown>) => p.then(() => assert.fail("expected a rejection"), (e) => e as { status?: number; message: string; retryAfterSeconds?: number });

test("a Gemini 429 whose text mentions the API key stays a 429 (rate limit), with its Retry-After; a real key error is still 401", async () => {
  project("GEMINI_API_KEY=g-key\n");
  for (const message of ["Quota exceeded for this API key", "API key quota exceeded", "api_key rate limit reached"]) {
    providers(() => Response.json({ error: { message } }, { status: 429, headers: { "retry-after": "21" } }));
    const e = await caught(extractInvoice(SAMPLE));
    assert.deepEqual([e.status, e.retryAfterSeconds, isRateLimit(e)], [429, 21, true], message);
  }
  for (const status of [400, 403]) {
    providers(() => Response.json({ error: { message: "API key not valid. Please pass a valid API key." } }, { status }));
    const e = await caught(extractInvoice(SAMPLE));
    assert.deepEqual([e.status, isRateLimit(e)], [401, false], `HTTP ${status} bad key`);
  }
});

test("fallback: Gemini 429 with a successful OpenRouter reply completes, and no other provider is called", async () => {
  project(BOTH);
  const calls = providers(() => Response.json({ error: { message: "API key quota exceeded" } }, { status: 429 }));
  assert.equal((await extractInvoice(SAMPLE)).extractor, "openrouter");
  assert.deepEqual(hosts(calls), [GEMINI, OPENROUTER], "one call each: no duplicate paid or retried requests");
});

test("fallback: Gemini 429 then a failing OpenRouter still reports Gemini's 429 and Retry-After, so the shared cooldown is recorded", async () => {
  project(BOTH);
  const calls = providers(() => Response.json({ error: { message: "API key quota exceeded" } }, { status: 429, headers: { "retry-after": "41" } }),
    () => Response.json({ error: { message: "bad request" } }, { status: 400 }));
  const e = await caught(extractInvoice(SAMPLE));
  assert.deepEqual([e.status, e.retryAfterSeconds, isRateLimit(e)], [429, 41, true]);
  assert.deepEqual(hosts(calls), [GEMINI, OPENROUTER]);
});

test("fallback: after a Gemini outage that is not a 429, an OpenRouter failure is what is reported", async () => {
  project(BOTH);
  providers(() => Response.json({ error: { message: "busy" } }, { status: 503 }), () => Response.json({ error: { message: "bad request" } }, { status: 400 }));
  assert.equal((await caught(extractInvoice(SAMPLE))).status, 400);
});

test("OpenRouter's own 429 (after a Gemini outage) is reported as a 429 with its Retry-After", { timeout: 20_000 }, async () => {
  project(BOTH);
  const calls = providers(() => Response.json({ error: { message: "busy" } }, { status: 503 }), () => Response.json({ error: { message: "x" } }, { status: 429, headers: { "retry-after": "17" } }));
  const e = await caught(extractInvoice(SAMPLE));
  assert.deepEqual([e.status, e.retryAfterSeconds, isRateLimit(e)], [429, 17, true]);
  assert.deepEqual(hosts(calls), [GEMINI, OPENROUTER, OPENROUTER], "OpenRouter's one built-in retry; Gemini is not called again");
});

test("Gemini 5xx is still retried locally", async () => {
  project("GEMINI_API_KEY=g-key\n");
  let n = 0;
  providers(() => (++n === 1 ? Response.json({ error: { message: "x" } }, { status: 503 }) : geminiOk()));
  mock.timers.enable({ apis: ["setTimeout"] });
  const run = extractInvoice(SAMPLE);
  for (let i = 0; i < 20 && n < 2; i++) { await new Promise((r) => setImmediate(r)); mock.timers.tick(6000); }
  assert.equal((await run).extractor, "gemini");
  assert.equal(n, 2);
});

test("retryAfterSeconds: seconds, HTTP date, RetryInfo; nothing when absent, zero, negative or unparseable", () => {
  const h = (v?: string) => ({ headers: new Headers(v ? { "retry-after": v } : {}) });
  assert.equal(retryAfterSeconds(h("30")), 30);
  assert.equal(retryAfterSeconds(h("1.2")), 2);
  assert.equal(retryAfterSeconds(h(new Date(1_000_000 + 90_000).toUTCString()), undefined, 1_000_000), 90);
  assert.equal(retryAfterSeconds(h("0")), undefined);
  assert.equal(retryAfterSeconds(h("soon")), undefined);
  assert.equal(retryAfterSeconds(h(new Date(0).toUTCString()), undefined, 1_000_000), undefined, "a date in the past");
  assert.equal(retryAfterSeconds(h(), { error: { details: [{ retryDelay: "33s" }] } }), 33);
  assert.equal(retryAfterSeconds(h("5"), { error: { details: [{ retryDelay: "33s" }] } }), 5, "the header wins");
  assert.equal(retryAfterSeconds(h(), { error: { details: [{ retryDelay: "soon" }, null] } }), undefined);
  assert.equal(retryAfterSeconds(h()), undefined);
});

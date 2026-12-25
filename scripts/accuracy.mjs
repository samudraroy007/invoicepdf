// How well does the app read real bills? Scores lib/extract.ts (the app's own extraction) against answers you wrote.
//
//   npm run accuracy               counts the bills and estimates the cost; reads nothing with AI
//   npm run accuracy -- --free     no AI and no cost: the basic text reader
//   npm run accuracy -- --ai       reads every bill with the paid AI provider (real cost)
//
// Folder: accuracy/ (git-ignored), or --dir=<folder>. Each bill (bill1.pdf, .jpg or .png) has an answer file with the same
// name (bill1.json) holding any of the fields in FIELDS. A field you leave out is not scored; null means "not on the bill".
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";

/** Answer-file field -> name in the report. */
export const FIELDS = { supplierName: "supplier", invoiceNumber: "number", invoiceDate: "date", total: "total", taxAmount: "tax", supplierTaxId: "GSTIN", lineItems: "line items" };

// Google's standard paid price in US dollars per million tokens for gemini-4-hydrogen (the default model in
// lib/extract.ts), read on 2026-12-25 from https://aistudio.google.com/docs/pricing. Output includes thinking.
const PRICE = { input: 1.5, output: 7.5 };
// Deliberately high guesses: a page is about 560 image tokens plus its text. A real run prints what was actually used.
const PAGE_TOKENS = 1500, PROMPT_TOKENS = 1500, ANSWER_TOKENS = 4000;

const plain = (s) => String(s).normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();
const compact = (s) => plain(s).replace(/ /g, "");
const CODES = ["invoiceNumber", "supplierTaxId", "hsnCode", "sku"];

/** Amounts to the cent; names ignoring capitals, spaces and punctuation; dates exactly. */
export function same(field, want, got) {
  if (want === null || got === null || got === undefined) return want === (got ?? null);
  if (typeof want === "number") return Math.abs(want - got) < 0.005;
  if (field === "invoiceDate") return want === got;
  return CODES.includes(field) ? compact(want) === compact(got) : plain(want) === plain(got);
}

/** { field: { right, of } } for one bill. A line is right only when every value written for it is; extra lines count against. */
export function score(want, got) {
  /** @type {Record<string, { right: number, of: number }>} */
  const out = {};
  for (const field of Object.keys(FIELDS)) {
    if (!(field in want)) continue;
    if (field !== "lineItems") {
      out[field] = { right: same(field, want[field], got[field]) ? 1 : 0, of: 1 };
      continue;
    }
    const left = [...got.lineItems];
    let right = 0;
    for (const line of want.lineItems) {
      const i = left.findIndex((l) => Object.keys(line).every((k) => same(k, line[k], l[k])));
      if (i < 0) continue;
      left.splice(i, 1);
      right++;
    }
    out[field] = { right, of: Math.max(want.lineItems.length, got.lineItems.length) };
  }
  return out;
}

const LINE_NUMBERS = ["quantity", "unitPrice", "discount", "taxRate", "taxAmount", "lineTotal"];
const LINE_FIELDS = ["description", "sku", "unit", "hsnCode", ...LINE_NUMBERS];

/** Catches typing mistakes in an answer file, which would otherwise look like the app reading badly. */
export function checkAnswer(a) {
  if (!a || typeof a !== "object" || Array.isArray(a) || !Object.keys(a).length) throw new Error("must be one { ... } with at least one field");
  const known = (o, list, where) => {
    for (const k of Object.keys(o)) if (!list.includes(k)) throw new Error(`unknown field "${k}"${where}; use ${list.join(", ")}`);
  };
  const numbers = (o, list) => {
    for (const k of list) if (k in o && o[k] !== null && typeof o[k] !== "number") throw new Error(`"${k}" must be a plain number like 1180.5, or null`);
  };
  known(a, Object.keys(FIELDS), "");
  numbers(a, ["total", "taxAmount"]);
  if (a.invoiceDate && !/^\d{4}-\d\d-\d\d$/.test(a.invoiceDate)) throw new Error('"invoiceDate" must look like 2026-12-25');
  if ("lineItems" in a) {
    if (!Array.isArray(a.lineItems)) throw new Error('"lineItems" must be a list');
    for (const l of a.lineItems) {
      known(l, LINE_FIELDS, " in lineItems");
      numbers(l, LINE_NUMBERS);
    }
  }
  return a;
}

const percent = ({ right, of }) => (of ? `${Math.round((100 * right) / of)}%` : "-");
const sum = (list) => list.reduce((a, b) => ({ right: a.right + b.right, of: a.of + b.of }), { right: 0, of: 0 });

function cell(s) {
  if (!s) return "";
  if (s.of === 1) return s.right ? "ok" : "WRONG";
  return `${s.right}/${s.of}`;
}

function mistakes(r) {
  const out = [];
  for (const f of Object.keys(r.scores)) {
    if (r.scores[f].right === r.scores[f].of) continue;
    if (f === "lineItems") {
      const keys = Object.keys(r.want.lineItems[0] ?? { description: 1, lineTotal: 1 });
      const got = r.got.lineItems.map((l) => Object.fromEntries(keys.map((k) => [k, l[k]])));
      out.push(`  ${r.name}: line items: expected ${JSON.stringify(r.want.lineItems)}`, `    got ${JSON.stringify(got)}`);
    } else out.push(`  ${r.name}: ${FIELDS[f]}: expected ${JSON.stringify(r.want[f])}, got ${JSON.stringify(r.got[f] ?? null)}`);
  }
  return out;
}

/** The report: one row per bill, the score per field over all bills, then what was wrong. */
export function report(results) {
  const fields = Object.keys(FIELDS);
  const total = (f) => percent(sum(results.map((r) => r.scores[f]).filter(Boolean)));
  const table = [
    ["bill", ...Object.values(FIELDS), "all"],
    ...results.map((r) => [r.name, ...fields.map((f) => cell(r.scores[f])), percent(sum(Object.values(r.scores)))]),
    ["ALL BILLS", ...fields.map(total), percent(sum(results.flatMap((r) => Object.values(r.scores))))],
  ];
  const width = table[0].map((_, i) => Math.max(...table.map((r) => r[i].length)));
  const lines = table.map((r) => r.map((c, i) => c.padEnd(width[i])).join("  ").trimEnd());
  const wrong = results.flatMap((r) => (r.error ? [`  ${r.name}: could not be read: ${r.error}`] : mistakes(r)));
  return [...lines, ...(wrong.length ? ["", "What was wrong:", ...wrong] : [])].join("\n");
}

/** Bills in `dir` with their answers, plus the problems that stop a bill being scored. */
export function loadBills(dir) {
  const names = fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
  const bills = [], problems = [];
  for (const name of names.filter((n) => /\.(pdf|jpe?g|png)$/i.test(n))) {
    const answer = name.replace(/\.\w+$/, ".json");
    if (!names.includes(answer)) {
      problems.push(`${name}: no answer file (${answer})`);
      continue;
    }
    try {
      bills.push({ name, file: path.join(dir, name), want: checkAnswer(JSON.parse(fs.readFileSync(path.join(dir, answer), "utf8"))) });
    } catch (e) {
      problems.push(`${answer}: ${e.message}`);
    }
  }
  return { bills, problems };
}

/** Reads each bill with `extract` and scores it. A bill that can't be read scores zero, as it would for a customer. */
export async function run(bills, extract) {
  const results = [];
  for (const { name, buf, want } of bills) {
    try {
      const { invoice } = await extract(buf);
      results.push({ name, want, got: invoice, scores: score(want, invoice) });
    } catch (e) {
      const scores = Object.fromEntries(Object.keys(want).map((f) => [f, { right: 0, of: f === "lineItems" ? want.lineItems.length : 1 }]));
      results.push({ name, want, error: ["ZodError", "SyntaxError"].includes(e.name) ? "the AI's answer was malformed" : e.message, scores });
    }
  }
  return results;
}

const dollars = (input, output) => `$${((input * PRICE.input + output * PRICE.output) / 1e6).toFixed(3)}`;

async function main() {
  const { values: o } = parseArgs({ options: { ai: { type: "boolean" }, free: { type: "boolean" }, dir: { type: "string", default: "accuracy" } } });
  if (o.ai && o.free) throw new Error("Choose --free or --ai, not both.");
  // Production rules: an AI provider is used only when it is paid and private. Free tiers may train on what they are
  // sent, so real bills must never reach them (aiConfig in lib/extract.ts).
  process.env.NODE_ENV = "production";
  if (!o.ai) process.env.EXTRACTOR = "heuristic";
  const { activeExtractor, aiConfig, extractInvoice, inspectPdf } = await import("../lib/extract.ts");
  const { isPhoto, photoToPdf } = await import("../lib/photo.ts");

  const { bills, problems } = loadBills(o.dir);
  const ready = [];
  let pages = 0;
  for (const b of bills) {
    try {
      let buf = fs.readFileSync(b.file);
      if (isPhoto(buf)) buf = Buffer.from(await photoToPdf(buf));
      const r = await inspectPdf(buf);
      if ("error" in r) throw new Error(r.error);
      pages += r.pages;
      ready.push({ ...b, buf });
    } catch (e) {
      problems.push(`${b.name}: ${e.message}`);
    }
  }
  if (problems.length) console.log(["Not scored:", ...problems.map((p) => `  ${p}`), ""].join("\n"));
  if (!ready.length) throw new Error(`No bills to score in ${o.dir}. Add bill1.pdf and bill1.json there (see docs/accuracy.md).`);

  if (!o.free) {
    const cost = dollars(ready.length * PROMPT_TOKENS + pages * PAGE_TOKENS, ready.length * ANSWER_TOKENS);
    console.log(`Bills: ${ready.length}, pages: ${pages}. Estimated AI cost: about ${cost} at gemini-4-hydrogen prices (you are set to ${aiConfig().geminiModel}).`);
    if (!o.ai) return console.log("Nothing was sent to AI. Add --free to score without AI, or --ai to run it and pay.");
    if (activeExtractor() === "heuristic") throw new Error("No paid, private AI provider is set up. In .env.local set GEMINI_API_KEY, and GEMINI_PAID_TIER=true once billing is on for the Google project.");
  }

  const used = { input: 0, output: 0 };
  const info = console.info;
  console.info = (...a) => { // lib/extract.ts logs token counts, never contents
    const m = String(a[0]).match(/input_tokens=(\d+) output_tokens=(\d+)/);
    if (!m) return;
    used.input += +m[1];
    used.output += +m[2];
  };
  const results = await run(ready, extractInvoice);
  console.info = info;
  console.log(report(results));
  if (o.ai) console.log(`\nTokens used: ${used.input} in, ${used.output} out, about ${dollars(used.input, used.output)}. Google's bill is the exact figure.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });

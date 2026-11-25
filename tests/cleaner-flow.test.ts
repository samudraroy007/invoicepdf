// Spreadsheet cleaner end to end: the API routes called directly, then the review actions the page performs.
import assert from "node:assert/strict";
import { test } from "node:test";
import ExcelJS from "exceljs";
import * as parse from "../app/api/cleaner/parse/route.ts";
import * as exp from "../app/api/cleaner/export/route.ts";
import type { Finding } from "../lib/cleaner/analyze.ts";
import { parseCsv } from "../lib/cleaner/csv.ts";
import { applyActions, freezeOriginal, sheetTable, type Action, type Workbook } from "../lib/cleaner/model.ts";
import { MAX_ROWS } from "../lib/cleaner/parse.ts";
import { resolution } from "../lib/cleaner/report.ts";
import { cellKey, cleanedCsv, defaultPicks, fixAction, reportCsv } from "../lib/cleaner/session.ts";

const CSV = [
  "ID,Supplier,Date,Amount,Note",
  "T1,Acme Ltd,2026-01-05,100.00,ok",
  "T1,Acme Ltd,2026-01-05,100.00,ok",
  "T2,  Beta  ,31/02/2026,abc,=HYPERLINK(\"x\")",
  "T3,Gamma,2026-01-07,,",
].join("\n");

async function upload(name: string, bytes: Uint8Array | string) {
  const fd = new FormData();
  fd.append("file", new File([new Uint8Array(typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes)], name));
  const res = await parse.POST(new Request("http://test.local/api/cleaner/parse", { method: "POST", body: fd }));
  return { status: res.status, body: await res.json() };
}
const loaded = async (name = "ledger.csv", bytes: Uint8Array | string = CSV) => {
  const { status, body } = await upload(name, bytes);
  assert.equal(status, 200, body.error);
  return { wb: freezeOriginal(body.workbook as Workbook), findings: body.findings as Finding[], summary: body.summary };
};
const rule = (fs: Finding[], r: string) => fs.find((f) => f.id.includes(`|${r}|`))!;
const exportXlsx = (body: unknown) => exp.POST(new Request("http://test.local/api/cleaner/export", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }));

test("parse: CSV upload returns the workbook, findings and summary", async () => {
  const { wb, findings, summary } = await loaded();
  assert.equal(wb.format, "csv");
  assert.equal(wb.sheets[0].rows.length, 4);
  for (const r of ["exact-dup", "bad-date", "bad-amount", "missing", "whitespace"]) assert.ok(rule(findings, r), r);
  assert.equal(summary.duplicateRows, 1);
  assert.ok(summary.errors > 0);
});

test("parse: XLSX with several sheets keeps every sheet and analyses each", async () => {
  const src = new ExcelJS.Workbook();
  src.addWorksheet("Sales").addRows([["Ref", "Amount"], ["R1", 10], ["R1", 10]]);
  src.addWorksheet("Costs").addRows([["Item", "Email"], ["Pen", "not-an-email"]]);
  const { wb, findings } = await loaded("book.xlsx", new Uint8Array(await src.xlsx.writeBuffer()));
  assert.deepEqual(wb.sheets.map((s) => s.name), ["Sales", "Costs"]);
  assert.ok(findings.some((f) => f.sheet === "Sales" && f.category === "duplicates"));
  assert.ok(findings.some((f) => f.sheet === "Costs" && f.category === "invalid"));
});

test("parse: rejects missing, unsupported, malformed, oversized and too-long files", async () => {
  const none = await parse.POST(new Request("http://test.local", { method: "POST", body: new FormData() }));
  assert.equal(none.status, 400);
  assert.equal((await upload("notes.pdf", "a,b")).status, 415);
  const fake = await upload("book.xlsx", "a,b\n1,2");
  assert.equal(fake.status, 422);
  assert.match(fake.body.error, /isn't one/);
  assert.equal((await upload("big.csv", new Uint8Array(10 * 1024 * 1024 + 1).fill(97))).status, 413);
  const long = await upload("long.csv", "a\n" + "1\n".repeat(MAX_ROWS + 1));
  assert.equal(long.status, 422);
  assert.match(long.body.error, /limit is 50,000/);
});

test("review: apply, multiple changes, undo and dismiss; the original is never modified", async () => {
  const { wb, findings } = await loaded();
  const before = JSON.stringify(wb);
  const dup = rule(findings, "exact-dup"), ws = rule(findings, "whitespace"), date = rule(findings, "bad-date"), neg = rule(findings, "missing");

  // Duplicates are only pre-selected (later copy), never applied on their own.
  assert.deepEqual(defaultPicks(dup).rows, [3]);
  let actions: Action[] = [fixAction(dup, defaultPicks(dup), "a1")!, fixAction(ws, {}, "a2")!];
  // Ambiguous duplicates with no picks produce no action.
  assert.equal(fixAction(dup, { rows: [] }, "x"), null);
  const typed = fixAction(date, { cells: { [cellKey(4, 2)]: "2026-02-28" } }, "a3")!;
  actions = [...actions, typed];

  let clean = applyActions(wb, actions).sheets[0];
  assert.equal(clean.rows.length, 3);
  assert.equal(clean.rows.find((r) => r.n === 4)!.cells[1], "Beta");
  assert.equal(clean.rows.find((r) => r.n === 4)!.cells[2], "2026-02-28");
  assert.equal(resolution(dup, actions, new Set()), "Fixed");

  // Undo the duplicate removal only: the row is back, the other fixes stay.
  actions = actions.filter((a) => a.id !== "a1");
  clean = applyActions(wb, actions).sheets[0];
  assert.equal(clean.rows.length, 4);
  assert.equal(clean.rows.find((r) => r.n === 4)!.cells[1], "Beta");
  assert.equal(resolution(dup, actions, new Set()), "Open");

  const dismissed = new Set([neg.id]);
  assert.equal(resolution(neg, actions, dismissed), "Dismissed");
  assert.equal(JSON.stringify(wb), before);
});

test("downloads: cleaned CSV, cleaned XLSX (all sheets) and the issue report hold the real data", async () => {
  const { wb, findings } = await loaded();
  const dup = rule(findings, "exact-dup"), ws = rule(findings, "whitespace"), amt = rule(findings, "bad-amount");
  const actions = [fixAction(dup, defaultPicks(dup), "a1")!, fixAction(ws, {}, "a2")!];
  const cleaned = applyActions(wb, actions);

  const csv = parseCsv(cleanedCsv(cleaned.sheets[0]));
  assert.deepEqual(csv[0], ["ID", "Supplier", "Date", "Amount", "Note"]);
  assert.equal(csv.length, 4); // header + 3 rows
  assert.equal(csv[2][1], "Beta");
  assert.equal(csv[2][4], "'=HYPERLINK(\"x\")"); // formula neutralised

  const res = await exportXlsx({ fileName: "ledger.csv", sheets: [...cleaned.sheets.map((s) => ({ name: s.name, rows: sheetTable(s) })), { name: "Second", rows: [["A"], ["1"]] }] });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-disposition")!, /ledger-cleaned\.xlsx/);
  const out = new ExcelJS.Workbook();
  await out.xlsx.load(await res.arrayBuffer());
  assert.deepEqual(out.worksheets.map((w) => w.name), ["ledger", "Second"]);
  assert.equal(out.worksheets[0].rowCount, 4);
  assert.equal(out.worksheets[0].getCell("B3").value, "Beta");

  const report = parseCsv(reportCsv(wb, findings, actions, new Set([amt.id])));
  assert.deepEqual(report[0], ["Sheet", "Category", "Severity", "Issue", "Row", "Column", "Original value", "Explanation", "Applied change", "Resolution"]);
  assert.ok(report.some((r) => r[4] === "3" && r[8] === "Row removed" && r[9] === "Fixed"));
  assert.ok(report.some((r) => r[3] === amt.title && r[6] === "abc" && r[9] === "Dismissed"));
  assert.ok(report.some((r) => r[1] === "Missing values" && r[9] === "Open"));
});

test("export: rejects empty or malformed payloads", async () => {
  assert.equal((await exportXlsx({})).status, 400);
  assert.equal((await exportXlsx({ sheets: [{ name: "x", rows: [[1, 2]] }] })).status, 400);
  assert.equal((await exp.POST(new Request("http://test.local", { method: "POST", body: "not json" }))).status, 400);
});

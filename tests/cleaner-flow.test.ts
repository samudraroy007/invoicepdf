// Spreadsheet cleaner end to end: read, analyze and export as the page does, then the review actions the page performs.
import assert from "node:assert/strict";
import { test } from "node:test";
import ExcelJS from "exceljs";
import { analyzeWorkbook, summarize, type Finding } from "../lib/cleaner/analyze.ts";
import { parseCsv } from "../lib/cleaner/csv.ts";
import { applyActions, freezeOriginal, sheetTable, type Action, type Workbook } from "../lib/cleaner/model.ts";
import { buildCleanXlsx, MAX_ROWS, readSpreadsheet } from "../lib/cleaner/parse.ts";
import { resolution } from "../lib/cleaner/report.ts";
import { cellKey, cleanedCsv, defaultPicks, fixAction, reportCsv } from "../lib/cleaner/session.ts";

const CSV = [
  "ID,Supplier,Date,Amount,Note",
  "T1,Acme Ltd,2026-01-05,100.00,ok",
  "T1,Acme Ltd,2026-01-05,100.00,ok",
  "T2,  Beta  ,31/02/2026,abc,=HYPERLINK(\"x\")",
  "T3,Gamma,2026-01-07,,",
].join("\n");

const upload = (name: string, bytes: Uint8Array | string) =>
  readSpreadsheet(new Uint8Array(typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes), name);
const loaded = async (name = "ledger.csv", bytes: Uint8Array | string = CSV) => {
  const r = await upload(name, bytes);
  assert.ok("workbook" in r, "error" in r ? r.error : "");
  const findings = analyzeWorkbook(r.workbook);
  return { wb: freezeOriginal(r.workbook as Workbook), findings, summary: summarize(findings) };
};
const rule = (fs: Finding[], r: string) => fs.find((f) => f.id.includes(`|${r}|`))!;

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

test("parse: rejects unsupported, malformed, oversized and too-long files", async () => {
  const error = async (name: string, bytes: Uint8Array | string) => {
    const r = await upload(name, bytes);
    return "error" in r ? r.error : "";
  };
  assert.match(await error("book.xlsx", "a,b\n1,2"), /isn't one/);
  assert.match(await error("big.csv", new Uint8Array(10 * 1024 * 1024 + 1).fill(97)), /10 MB limit/);
  assert.match(await error("long.csv", "a\n" + "1\n".repeat(MAX_ROWS + 1)), /limit is 50,000/);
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

  const bytes = await buildCleanXlsx([...cleaned.sheets.map((s) => ({ name: s.name, rows: sheetTable(s) })), { name: "LEDGER", rows: [["A"], ["1"]] }]);
  const out = new ExcelJS.Workbook();
  await out.xlsx.load(bytes.buffer as ArrayBuffer);
  assert.deepEqual(out.worksheets.map((w) => w.name), ["ledger", "LEDGER (2)"]);
  assert.equal(out.worksheets[0].rowCount, 4);
  assert.equal(out.worksheets[0].getCell("B3").value, "Beta");

  const report = parseCsv(reportCsv(wb, findings, actions, new Set([amt.id])));
  assert.deepEqual(report[0], ["Sheet", "Category", "Severity", "Issue", "Row", "Column", "Original value", "Explanation", "Applied change", "Resolution"]);
  assert.ok(report.some((r) => r[4] === "3" && r[8] === "Row removed" && r[9] === "Fixed"));
  assert.ok(report.some((r) => r[3] === amt.title && r[6] === "abc" && r[9] === "Dismissed"));
  assert.ok(report.some((r) => r[1] === "Missing values" && r[9] === "Open"));
});

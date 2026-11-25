// Spreadsheet cleaner library: synthetic data only.
import assert from "node:assert/strict";
import { test } from "node:test";
import ExcelJS from "exceljs";
import { analyzeWorkbook } from "../lib/cleaner/analyze.ts";
import { parseCsv, toCsv } from "../lib/cleaner/csv.ts";
import { applyActions, freezeOriginal, sheetTable, type Action } from "../lib/cleaner/model.ts";
import { buildCleanXlsx, readSpreadsheet } from "../lib/cleaner/parse.ts";
import { readAmount, toIsoDate, dateOrder } from "../lib/cleaner/values.ts";
import { reportRows } from "../lib/cleaner/report.ts";

const CSV = [
  "Transaction ID,Supplier, Invoice Date ,Amount,Email,",
  "T1,Acme Ltd,2026-01-05,100.00,a@x.com,",
  "T1,Acme Ltd,2026-01-05,100.00,a@x.com,", // exact duplicate
  "T2,ACME LTD,05/01/2026,\"$1,200.50\",bad-email,", // case variant, other date format, symbol amount, bad email
  "T2,Beta Co,31/02/2026,abc,b@x.com,", // conflicting ID, impossible date, non-numeric
  "T3,  Gamma  ,2026-01-07,-5,c@x.com,",
  ",,,,,",
  "T4,acme ltd,2026-01-05,100,d@x.com,", // same supplier+date+amount as T1, different row
  "T5,,2026-01-08,10,e@x.com,",
].join("\n");

async function load(text = CSV, name = "test.csv") {
  const r = await readSpreadsheet(Buffer.from(text), name);
  assert.ok("workbook" in r, "error" in r ? r.error : "");
  return freezeOriginal(r.workbook);
}
const find = (fs: ReturnType<typeof analyzeWorkbook>, rule: string) => fs.find((f) => f.id.includes(`|${rule}|`));

test("values: dates and amounts", () => {
  assert.equal(toIsoDate("05/01/2026", "dmy"), "2026-01-05");
  assert.equal(toIsoDate("03/04/2026", null), null); // ambiguous: never guessed
  assert.equal(toIsoDate("31/02/2026", "dmy"), "invalid");
  assert.equal(toIsoDate("14 Oct 2026", null), "2026-10-14");
  assert.equal(dateOrder(["13/01/2026", "03/04/2026"]), "dmy");
  assert.deepEqual(readAmount("$1,200.50"), { value: 1200.5, style: "currency+thousands" });
  assert.equal(readAmount("(120.00)")!.value, -120);
  assert.equal(readAmount("1.234,50 €")!.value, 1234.5);
  assert.equal(readAmount("abc"), null);
});

test("CSV round trip with quotes, commas and newlines; formula cells are neutralised", () => {
  const rows = [["a", "b,c", 'say "hi"', "line\nbreak"], ["=SUM(A1)", "-5", "", "x"]];
  const back = parseCsv(toCsv(rows));
  assert.deepEqual(back[0], rows[0]);
  assert.equal(back[1][0], "'=SUM(A1)");
  assert.equal(back[1][1], "-5");
});

test("analysis finds duplicates, missing, formatting, invalid and structural issues", async () => {
  const wb = await load();
  const f = analyzeWorkbook(wb);
  assert.deepEqual(find(f, "exact-dup")!.cells.map((c) => [c.row, c.remove]), [[2, false], [3, true]]);
  const id = find(f, "dup-id")!;
  assert.equal(id.severity, "error");
  assert.deepEqual(id.cells.map((c) => c.row), [4, 5]); // T2 conflicts; T1 rows are identical so not a conflict
  assert.ok(find(f, "combo-dup")!.cells.some((c) => c.row === 8)); // T4 matches T1 on supplier/date/amount
  assert.deepEqual(find(f, "missing")!.cells.map((c) => c.row), [9]);
  assert.deepEqual(find(f, "bad-date")!.cells.map((c) => c.value), ["31/02/2026"]);
  const dateFix = find(f, "date-format")!.fix!;
  assert.deepEqual(dateFix.kind === "setCells" ? dateFix.cells.map((c) => c.to) : null, ["2026-01-05"]);
  assert.deepEqual(find(f, "bad-amount")!.cells.map((c) => c.value), ["abc"]);
  assert.deepEqual(find(f, "email")!.cells.map((c) => c.value), ["bad-email"]);
  assert.ok(find(f, "whitespace")!.cells.some((c) => c.value === "  Gamma  " && c.suggestion === "Gamma"));
  assert.ok(find(f, "case")!.cells.some((c) => c.value === "ACME LTD" && c.suggestion === "Acme Ltd"));
  assert.deepEqual(find(f, "empty-rows")!.cells.map((c) => c.row), [7]);
  assert.equal(find(f, "empty-cols")!.cells.length, 1);
  assert.ok(find(f, "tidy-names")!.cells.some((c) => c.value === " Invoice Date " && c.suggestion === "Invoice Date"));
  assert.equal(find(f, "negative"), undefined, "1 negative in 7 amounts (>10%) is not flagged");
});

test("actions rebuild a cleaned copy; the original never changes; undo = drop the action", async () => {
  const wb = await load();
  const before = JSON.stringify(wb);
  const f = analyzeWorkbook(wb);
  const acts: Action[] = ["exact-dup", "empty-rows", "empty-cols", "whitespace"].map((r, i) => ({ ...find(f, r)!.fix!, id: String(i), findingId: find(f, r)!.id }) as Action);
  const clean = applyActions(wb, acts);
  assert.equal(clean.sheets[0].rows.length, 6); // 8 data rows − 1 duplicate − 1 empty
  assert.equal(sheetTable(clean.sheets[0])[0].length, 5); // empty column gone
  assert.equal(JSON.stringify(wb), before);
  assert.throws(() => { (wb.sheets[0].rows[0].cells as string[])[0] = "x"; });
  assert.equal(applyActions(wb, acts.slice(0, 1)).sheets[0].rows.length, 7); // undo the later actions
  const report = reportRows(wb, f, acts, new Set());
  assert.ok(report.some((r) => r[4] === "3" && r[8] === "Row removed" && r[9] === "Fixed"));
});

test("XLSX: multiple sheets in, formulas as values, merged cells, cleaned workbook out", async () => {
  const src = new ExcelJS.Workbook();
  const a = src.addWorksheet("Sales");
  a.addRows([["Ref", "Amount"], ["R1", 10], ["R2", 20]]);
  a.getCell("B4").value = { formula: "SUM(B2:B3)", result: 30 };
  a.mergeCells("A6:B6");
  a.getCell("A6").value = "Note";
  src.addWorksheet("Costs").addRows([["Item", "Date"], ["Pen", new Date(Date.UTC(2026, 0, 2))]]);
  const r = await readSpreadsheet(Buffer.from(await src.xlsx.writeBuffer()), "book.xlsx");
  assert.ok("workbook" in r);
  const [sales, costs] = r.workbook.sheets;
  assert.deepEqual([sales.name, costs.name], ["Sales", "Costs"]);
  assert.equal(sales.rows.find((x) => x.n === 4)!.cells[1], "30");
  assert.deepEqual(sales.rows.find((x) => x.n === 6)!.cells, ["Note", ""]);
  assert.deepEqual(sales.merges, ["A6:B6"]);
  assert.equal(costs.rows[0].cells[1], "2026-01-02");

  const out = new ExcelJS.Workbook();
  await out.xlsx.load(await buildCleanXlsx(r.workbook.sheets.map((s) => ({ name: s.name, rows: sheetTable(s) }))) as unknown as ArrayBuffer);
  assert.deepEqual(out.worksheets.map((w) => w.name), ["Sales", "Costs"]);
  assert.equal(out.getWorksheet("Sales")!.getCell("B2").value, 10);
});

test("content is checked, not the extension", async () => {
  assert.match((await readSpreadsheet(Buffer.from("a,b\n1,2"), "x.xlsx") as { error: string }).error, /isn't one/);
  assert.match((await readSpreadsheet(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0, 0, 0, 0, 0]), "x.xls") as { error: string }).error, /old Excel/);
  assert.match((await readSpreadsheet(Buffer.from([0x50, 0x4b, 3, 4, 1, 2, 3]), "x.csv") as { error: string }).error, /contains a workbook/);
  assert.match((await readSpreadsheet(Buffer.alloc(0), "x.csv") as { error: string }).error, /empty/);
});

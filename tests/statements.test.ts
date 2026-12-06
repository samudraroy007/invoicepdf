// Bank statements add-on: balance-chain checks, the no-AI reader, storage on both repositories, and add-on price keys.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { before, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { priceKeyOf } from "../lib/billing.ts";
import { allRegionalPricing, regionalPricing } from "../lib/pricing.ts";
import { jsonRepo } from "../lib/repo/json.ts";
import { createSupabaseRepo } from "../lib/repo/supabase.ts";
import type { Repo } from "../lib/repo/index.ts";
import type { Doc } from "../lib/schema.ts";
import { emptyStatement, maskAccount, parseStatementText, validateStatement, type Statement } from "../lib/statement.ts";
import { pgrest } from "./postgrest.ts";
import { migrate } from "./pglite.ts";

const tx = (o: Partial<Statement["transactions"][0]>) => ({ date: "2026-11-01", description: "x", reference: null, debit: null, credit: null, balance: null, sourcePage: 1, ...o });
const good: Statement = { ...emptyStatement(), openingBalance: 1000, closingBalance: 1150,
  transactions: [tx({ credit: 500, balance: 1500 }), tx({ debit: 350, balance: 1150 })] };

test("checks: a reconciling chain is clean; a misread balance flags its own row and the next, not the rest", () => {
  assert.deepEqual(validateStatement(good), []);
  const bad = { ...good, closingBalance: 1150, transactions: [tx({ credit: 500, balance: 1580 }), tx({ debit: 350, balance: 1150 })] };
  const fields = validateStatement(bad).map((i) => i.field);
  assert.deepEqual(fields, ["transactions.0.balance", "transactions.1.balance"], "row 0 is wrong, so row 1 (read from the printed 1580) is flagged too");
  assert.ok(validateStatement({ ...good, closingBalance: 999 }).some((i) => i.field === "closingBalance" && i.kind === "mismatch"));
  assert.ok(validateStatement({ ...good, transactions: [] }).some((i) => i.field === "transactions" && i.severity === "error"));
});

test("account numbers keep only their last 4 digits", () => {
  assert.equal(maskAccount({ ...good, accountNumberLast4: "XXXX-1234-5678" }).accountNumberLast4, "5678");
  assert.equal(maskAccount({ ...good, accountNumberLast4: "none" }).accountNumberLast4, null);
});

test("no-AI reader: accepts a statement only when its balance chain holds; direction comes from the balance", () => {
  const page = ["Opening Balance 1,000.00", "01/11/2026  Salary NOV  500.00  1,500.00", "03/11/2026  Rent  350.00  1,150.00"].join("\n");
  const s = parseStatementText([page])!;
  assert.deepEqual(s.transactions.map((t) => [t.date, t.debit, t.credit, t.balance]), [["2026-11-01", null, 500, 1500], ["2026-11-03", 350, null, 1150]]);
  assert.equal(s.closingBalance, 1150);
  assert.deepEqual(validateStatement(s), []);
  assert.equal(parseStatementText([page.replace("1,150.00", "1,190.00")]), null, "a break hands it to the AI");
  assert.equal(parseStatementText(["01/11/2026 Salary 500.00 1,500.00"]), null, "no opening balance: not guessed");
});

test("add-on prices: every plan has a bank variant with its own key, and the key reads back as the same plan", () => {
  const us = regionalPricing("US").prices.pro;
  assert.equal(us.bank.label, "$103.99");
  assert.equal(us.bank.priceKey, "pro-bank-t1-usd-month");
  assert.equal(regionalPricing("IN").bankAddOn.label, "₹1,299");
  const keys = allRegionalPricing().flatMap((r) => Object.values(r.prices).flatMap((p) => [p.priceKey, p.yearly.priceKey, p.bank.priceKey, p.bank.yearly.priceKey]));
  assert.equal(new Set(keys).size, keys.length, "no key is shared");
  assert.equal(priceKeyOf("nonexistent"), null);
});

const pg = new PGlite();
const A = "00000000-0000-4000-8000-0000000000a2";
before(async () => {
  await migrate(pg);
  await pg.query("insert into auth.users (id, email) values ($1, 'a2@example.com')", [A]);
});

for (const [name, repo] of [["json", jsonRepo], ["postgres", createSupabaseRepo(() => pgrest(pg))]] as [string, Repo][]) {
  test(`${name}: statements are stored beside invoices but never listed as invoices`, async () => {
    const at = new Date().toISOString();
    const st: Doc = { id: randomUUID(), userId: A, kind: "bank_statement", statement: null, fileName: "s.pdf", size: 1, pages: 2, status: "queued", extractor: null, error: null, invoice: null, issues: [], createdAt: at, updatedAt: at };
    await repo.insertDocument(st);
    assert.equal((await repo.listDocuments(A)).some((d) => d.id === st.id), false);
    assert.equal(await repo.getDocument(A, st.id), undefined);
    assert.equal((await repo.listStatements(A)).filter((d) => d.id === st.id).length, 1);

    const r = await repo.updateStatement(A, st.id, (d) => (Object.assign(d, { statement: good, status: "needs_review", issues: validateStatement(good) }), "ok"));
    assert.equal(r, "ok");
    const back = (await repo.getStatement(A, st.id))!;
    assert.deepEqual([back.status, back.statement?.closingBalance, back.statement?.transactions.length], ["needs_review", 1150, 2]);
    assert.equal(await repo.updateStatement(A, randomUUID(), () => "x"), undefined);
    assert.deepEqual(await repo.deleteDocuments(A, [st.id]), [st.id]);
  });
}

test("postgres queue: a statement job is enqueued with its kind, claimed after invoices, and completed with usage", async () => {
  const { createJobQueue } = await import("../lib/queue.ts");
  const repo = createSupabaseRepo(() => pgrest(pg));
  const queue = createJobQueue(() => pgrest(pg));
  const at = new Date().toISOString();
  const st: Doc = { id: randomUUID(), userId: A, kind: "bank_statement", statement: null, fileName: "q.pdf", size: 1, pages: 3, status: "queued", extractor: null, error: null, invoice: null, issues: [], createdAt: at, updatedAt: at };
  await repo.insertDocument(st);
  assert.ok(await queue.enqueue(A, st.id));
  const job = (await queue.claim("w1", 60))!;
  assert.deepEqual([job.kind, job.documentId], ["bank_statement", st.id]);
  const lease = { jobId: job.id, worker: "w1", attempt: job.attempts, documentId: st.id };
  await repo.updateStatement(A, st.id, (d) => void Object.assign(d, { statement: good, status: "needs_review", issues: [] }), lease);
  const back = (await repo.getStatement(A, st.id))!;
  assert.deepEqual([back.status, back.statement?.transactions.length], ["needs_review", 2]);
  const usage = (await pg.query<{ kind: string; pages: number }>("select kind, pages from public.usage_records where job_id = $1", [job.id])).rows;
  assert.deepEqual(usage, [{ kind: "bank_statement", pages: 3 }]);
  await assert.rejects(repo.updateStatement(A, st.id, () => {}, lease), "a finished job's lease saves nothing again");
});

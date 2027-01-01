// The document list and dashboard queries: both stores must give the same answers, and those the pages gave when they
// loaded every document. Real migrations on PGlite through the PostgREST stand-in, and the JSON store.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { before, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import * as exportRoute from "../app/api/export/route.ts";
import { FIRST_DIR, type SortKey } from "../lib/doc-sort.ts";
import type { DocSearch, Repo } from "../lib/repo/index.ts";
import { repo as routeRepo } from "../lib/repo/index.ts";
import { jsonRepo } from "../lib/repo/json.ts";
import { createSupabaseRepo } from "../lib/repo/supabase.ts";
import { exportCheck, issueKind } from "../lib/review.ts";
import { emptyInvoice, type Doc, type DocStatus, type Invoice, type Issue } from "../lib/schema.ts";
import { lastMonths, pagesThisMonth } from "../lib/usage.ts";
import { asUser, migrate } from "./pglite.ts";
import { pgrest } from "./postgrest.ts";
import { USER_A, USER_B } from "./supabase-server-stub.mjs";

const db = new PGlite();
const reads: string[] = [];
const pg = createSupabaseRepo(() => pgrest(db, { beforeSelect: (table, filtered) => void reads.push(`${table}: ${filtered.join(", ")}`) }));
const stores: [string, Repo][] = [["postgres", pg], ["json", jsonRepo]];

const NOW = new Date();
const MONTHS = lastMonths(NOW);
const STATUSES: DocStatus[] = ["on_hold", "queued", "processing", "needs_review", "ready", "failed"];
const issue = (o: Partial<Issue>): Issue => ({ field: "total", message: "x", severity: "warning", ...o });
const docs: Doc[] = [];
let client = "";

/** 60 varied documents: every status, missing values, ties, old-style issues, odd dates and search characters. */
function make(i: number, userId: string): Doc {
  const createdAt = new Date(NOW.getTime() - 60_000 - i * 26 * 3_600_000).toISOString(); // about two months back
  const status = STATUSES[i % 6];
  const live = status === "queued" || status === "processing";
  const invoice: Invoice | null = i % 6 < 3 ? null : {
    ...emptyInvoice(),
    supplierName: [null, "Acme 50% Off_Ltd", "Zeta \\ Sons", "acme steel"][i % 4], customerName: i % 5 ? "Harbor" : null, invoiceNumber: i % 7 ? `INV-${i}` : null,
    invoiceDate: [`${MONTHS[i % 6]}-0${1 + (i % 9)}`, null, "31/12/2026", `${MONTHS[5]}-15`, ""][i % 5],
    total: [100, 100, null, 0, -25.5, 1234.56][(i >> 2) % 6], taxAmount: i % 2 ? 5.1 : null, currency: ["INR", "USD", null, "INR"][(i >> 1) % 4],
  };
  return {
    id: randomUUID(), userId, fileName: `scan ${i}${i % 10 ? "" : " URGENT"}.pdf`, size: 1000, pages: 1 + (i % 3), status, extractor: null, error: null, invoice,
    issues: [[], [issue({ kind: "duplicate" })], [issue({ message: "Possible duplicate of a.pdf", severity: "error" })], [issue({ message: "Duplicate number not found" })], [issue({ kind: "mismatch", severity: "error", message: "duplicate" })]][i % 5],
    quality: null, clientId: null, review: invoice ? { reviewedAt: i % 4 ? null : createdAt, corrections: [] } : undefined,
    createdAt, updatedAt: live ? new Date(NOW.getTime() - 1000 - i).toISOString() : new Date(NOW.getTime() - ((i * 37) % 61) * 3_600_000).toISOString(),
    expiresAt: new Date(NOW.getTime() + (1 + ((i * 17) % 23)) * 86_400_000).toISOString(),
  };
}

before(async () => {
  await migrate(db);
  await db.query("insert into auth.users (id) values ($1), ($2)", [USER_A, USER_B]);
  for (let i = 0; i < 60; i++) docs.push(make(i, USER_A));
  // Triggers stamp updated_at with now(); the test needs the values above.
  await db.exec("alter table public.documents disable trigger user");
  for (const d of [...docs, make(1, USER_B)]) for (const [, r] of stores) await r.insertDocument(structuredClone(d));
  for (const d of docs) await db.query("update public.documents set updated_at = $2, created_at = $3 where id = $1", [d.id, d.updatedAt, d.createdAt]);
  // Client folders: the two stores make their own ids, so use the database's in both.
  client = (await pg.addClient(USER_A, "Shop")).id;
  for (const d of docs.filter((_, i) => i % 3 === 0)) {
    d.clientId = client;
    await pg.setDocumentsClient(USER_A, [d.id], client);
  }
  await db.exec("alter table public.documents enable trigger user");
  await jsonRepo.updateDocuments(USER_A, (all) => all.forEach((x) => (x.clientId = docs.find((d) => d.id === x.id)!.clientId)));
});

/** What the page did before: everything loaded (newest first), then filtered and sorted in JavaScript. */
function expected({ statuses, duplicates, client: c, q, sort, dir }: Partial<DocSearch>) {
  const hits = docs.filter((d) => {
    if (c && (d.clientId ?? "none") !== c) return false;
    if (duplicates && !d.issues.some((i) => issueKind(i) === "duplicate")) return false;
    if (statuses && !statuses.includes(d.status)) return false;
    return !q || [d.fileName, d.invoice?.supplierName, d.invoice?.invoiceNumber, d.invoice?.customerName].some((v) => v?.toLowerCase().includes(q.toLowerCase()));
  });
  const STATUS = ["on_hold", "needs_review", "failed", "queued", "processing", "ready"];
  const value = (d: Doc) => ({
    supplier: d.invoice?.supplierName?.toLowerCase(), number: d.invoice?.invoiceNumber?.toLowerCase(), date: d.invoice?.invoiceDate, uploaded: d.createdAt,
    deletes: d.expiresAt, status: STATUS.indexOf(d.status), issues: d.invoice ? d.issues.length : null, file: d.fileName.toLowerCase(), total: d.invoice?.total,
    activity: ["failed", "needs_review", "ready"].includes(d.status) ? d.updatedAt : d.createdAt,
  })[sort ?? "uploaded"];
  const blank = (d: Doc) => value(d) == null || value(d) === "";
  const filled = hits.filter((d) => !blank(d)).toSorted((a, b) => (value(a)! < value(b)! ? -1 : value(a)! > value(b)! ? 1 : 0) * (dir === "asc" ? 1 : -1));
  return [...filled, ...hits.filter(blank)]; // blanks last either way; ties and blanks stay newest first
}

test("every filter, search and sort gives the same documents in the same order as before, in both stores", async () => {
  const cases: Partial<DocSearch>[] = [
    {}, { sort: "activity" }, ...(Object.keys(FIRST_DIR) as SortKey[]).flatMap((sort) => [{ sort }, { sort, dir: "asc" as const }, { sort, dir: "desc" as const }]), { statuses: ["needs_review", "on_hold"] }, { statuses: ["nonsense"] }, { duplicates: true },
    { client: "none" }, { client }, { client, sort: "total", statuses: ["ready"] }, { client: randomUUID() },
    ...["acme", "ACME", "50%", "off_l", "\\", "inv-1", "harbor", "urgent", "'; drop table", "zzz"].map((q) => ({ q })),
  ];
  for (const [name, r] of stores)
    for (const c of cases) {
      const want = expected(c);
      const got = await r.searchDocuments(USER_A, { ...c, size: 100 });
      assert.deepEqual(got.docs.map((d) => d.id), want.map((d) => d.id), `${name} ${JSON.stringify(c)}`);
      assert.equal(got.total, want.length);
      assert.deepEqual(got.statuses, Object.fromEntries(STATUSES.map((s) => [s, 10])), "counts ignore the filters");
    }
  assert.ok(expected({ duplicates: true }).length && expected({ q: "50%" }).length && expected({ q: "\\" }).length, "the cases match something");
});

test("paging: pages join up to the whole list; a page past the end gives the last one; nonsense gives the first", async () => {
  for (const [name, r] of stores) {
    const pages = await Promise.all([1, 2, 3].map((page) => r.searchDocuments(USER_A, { page, size: 25, sort: "total" })));
    assert.deepEqual(pages.map((p) => p.docs.length), [25, 25, 10], name);
    assert.deepEqual(pages.flatMap((p) => p.docs.map((d) => d.id)), expected({ sort: "total" }).map((d) => d.id), name);
    assert.deepEqual(await Promise.all([99, 1e20, -5, NaN, 2.7].map(async (page) => (await r.searchDocuments(USER_A, { page, size: 25 })).page)), [3, 3, 1, 1, 2], name);
    const none = await r.searchDocuments(USER_A, { q: "zzz", page: 4, size: 25 });
    assert.deepEqual([none.docs, none.total, none.page], [[], 0, 1], name);
  }
});

test("dashboard totals match the full calculation in both stores", async () => {
  const dated = docs.map((d) => d.invoice).filter((i) => i?.invoiceDate && i.total !== null && i.currency === "INR").map((i) => i!);
  const round = (n: number) => Math.round(n * 100) / 100;
  const months = MONTHS.map((key) => dated.filter((i) => i.invoiceDate!.startsWith(key))).map((own, i) => ({
    key: MONTHS[i], total: round(own.reduce((n, x) => n + x.total!, 0)), tax: round(own.reduce((n, x) => n + (x.taxAmount ?? 0), 0)), count: own.length,
  })).filter((m) => m.count);
  assert.ok(months.length > 1);
  for (const [name, r] of stores) {
    const s = await r.documentStats(USER_A, NOW);
    assert.deepEqual({ ...s, months: s.months.map((m) => ({ ...m, total: round(m.total), tax: round(m.tax) })) }, { pages: pagesThisMonth(docs, NOW), check: exportCheck(docs), currency: "INR", months }, name);
    assert.deepEqual(await r.documentStats(randomUUID(), NOW), { pages: 0, check: { count: 0, critical: 0, unreviewed: 0 }, currency: null, months: [] }, name);
  }
});

test("another customer's documents are never listed or counted", async () => {
  for (const [name, r] of stores) {
    const b = await r.searchDocuments(USER_B, { size: 100 });
    assert.deepEqual([b.total, b.docs.every((d) => d.userId === USER_B)], [1, true], name);
    assert.equal((await r.searchDocuments(randomUUID(), { size: 100 })).total, 0, name);
  }
});

test("a page loads only its own documents, never the whole history; browser roles can't call the functions", async () => {
  reads.length = 0;
  await pg.searchDocuments(USER_A, { size: 25 });
  await pg.documentStats(USER_A);
  const whole = reads.filter((r) => /^(documents|invoices|invoice_line_items): /.test(r) && !/ in\b| </.test(r));
  assert.deepEqual(whole, [], "every read is limited to the page's ids (or to stale jobs)");
  for (const who of [USER_A, null]) {
    await assert.rejects(asUser(db, who, "select public.search_documents($1, null, false, null, null, 'uploaded', 1, 25)", [USER_A]), /permission denied/);
    await assert.rejects(asUser(db, who, "select public.document_stats($1, now(), '2026-01', '2026-06')", [USER_A]), /permission denied/);
  }
});

test("exporting everything still includes every extracted document, not one page", async () => {
  for (const [name, r] of stores) {
    Object.assign(routeRepo, r);
    const csv = await (await exportRoute.GET(new Request("http://t/api/export?format=csv"))).text();
    for (const d of docs) assert.equal(csv.includes(`INV-${docs.indexOf(d)},`), !!d.invoice?.invoiceNumber, `${name}: ${d.fileName}`);
    assert.equal((await r.listExports(USER_A))[0].docIds.length, docs.filter((d) => d.invoice).length, name);
  }
});

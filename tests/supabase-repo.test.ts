// The real SupabaseRepo (lib/repo/supabase.ts) against the real migrations on PGlite, through tests/postgrest.ts
// (PostgREST-shaped, service_role, max-rows cap). No network and no real Supabase project.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { before, beforeEach, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { selectRepo } from "../lib/repo/index.ts";
import { jsonRepo } from "../lib/repo/json.ts";
import { RepoError } from "../lib/repo/errors.ts";
import { normalizeDoc } from "../lib/repo/mappers.ts";
import { createSupabaseRepo } from "../lib/repo/supabase.ts";
import { LOCAL_OWNER } from "../lib/owner.ts";
import { revalidateAll } from "../lib/pipeline.ts";
import { emptyInvoice, type Doc, type ExportRecord, type Invoice, type LineItem } from "../lib/schema.ts";
import { pgrest } from "./postgrest.ts";
import { migrate } from "./pglite.ts";

const db = new PGlite();
const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
let hook: ((what: string) => Promise<void> | void) | undefined;
let selectHook: ((table: string, filtered: string[]) => Promise<void> | void) | undefined;
let maxRows = 1000;
let client = () => pgrest(db, { maxRows, beforeWrite: (w) => hook?.(w), beforeSelect: (t, f) => selectHook?.(t, f) });
const repo = createSupabaseRepo(() => client());

before(async () => {
  await migrate(db);
  await db.query("insert into auth.users (id, email) values ($1, 'a@example.com'), ($2, 'b@example.com')", [A, B]);
});
beforeEach(async () => {
  hook = undefined;
  selectHook = undefined;
  maxRows = 1000;
  client = () => pgrest(db, { maxRows, beforeWrite: (w) => hook?.(w), beforeSelect: (t, f) => selectHook?.(t, f) });
  await db.exec("delete from public.documents; delete from public.exports;");
});

const line = (o: Partial<LineItem> = {}): LineItem => ({
  description: "Widget", sku: null, quantity: 0, unit: null, unitPrice: 10.5, discount: null, taxRate: 0,
  taxAmount: null, lineTotal: 0, sourcePage: null, hsnCode: null, ...o,
});
const invoice = (o: Partial<Invoice> = {}): Invoice => ({
  ...emptyInvoice(), supplierName: "Acme", invoiceNumber: "INV-1", invoiceDate: "2026-11-01", currency: "INR",
  subtotal: 21, discount: 0, taxAmount: null, total: 21, amountPaid: 0, amountDue: 21,
  lineItems: [line({ description: "first" }), line({ description: "second", sourcePage: 2 }), line({ description: "third" })],
  uncertainFields: ["dueDate"], ...o,
});
const doc = (o: Partial<Doc> = {}): Doc => {
  const at = new Date().toISOString();
  return {
    id: randomUUID(), userId: A, fileName: "invoice.pdf", size: 1000, pages: 2, status: "ready", extractor: null, error: null,
    invoice: null, issues: [], quality: { kind: "digital", scannedPages: [], warnings: [], acknowledgedAt: null },
    createdAt: at, updatedAt: at, expiresAt: new Date(Date.parse(at) + 7 * 86_400_000).toISOString(), ...o,
  };
};
const noTime = (d: Doc | undefined) => d && { ...d, updatedAt: "" };
const version = async (id: string) => Number((await db.query<{ v: string }>("select version as v from public.documents where id = $1", [id])).rows[0]?.v);
const count = async (sql: string, p: unknown[] = []) => (await db.query<{ n: number }>(`select count(*)::int as n ${sql}`, p)).rows[0].n;
const code = (c: string) => (e: unknown) => e instanceof RepoError && e.code === c;
const exp = (userId: string, at: string, id: string = randomUUID()): ExportRecord => ({ id, userId, at, format: "csv", docIds: [randomUUID()] });

// ---------- documents ----------

test("invoice-less document: insert and read back, nulls kept", async () => {
  const d = doc({ quality: null, status: "on_hold" });
  const writes: string[] = [];
  hook = (w) => void writes.push(w);
  await repo.insertDocument(d);
  assert.deepEqual(writes, ["insert documents"]); // no RPC, no cleanup path
  assert.deepEqual(await repo.getDocument(A, d.id), normalizeDoc(d));
  assert.deepEqual(await repo.listDocuments(A), [normalizeDoc(d)]);
  assert.equal(await version(d.id), 1);
});

test("document with invoice and line items: nulls, zeros and line order survive", async () => {
  const d = doc({ invoice: invoice(), review: { reviewedAt: null, corrections: [] } });
  const writes: string[] = [];
  hook = (w) => void writes.push(w);
  await repo.insertDocument(d);
  assert.deepEqual(writes, ["insert documents", "rpc save_document_state"]); // nothing deleted
  assert.equal(await version(d.id), 2);
  const got = await repo.getDocument(A, d.id);
  assert.deepEqual(noTime(got), noTime(normalizeDoc(d)));
  assert.deepEqual(got!.invoice!.lineItems.map((l) => l.description), ["first", "second", "third"]);
  assert.equal(got!.invoice!.discount, 0);
  assert.equal(got!.invoice!.taxAmount, null);
  assert.equal(got!.invoice!.lineItems[0].quantity, 0);
});

test("updateDocuments: extraction, review and clearing go through the RPC; version +1 per save", async () => {
  const d = doc({ status: "queued" });
  await repo.insertDocument(d);

  await repo.updateDocuments(A, (docs) => Object.assign(docs[0], { invoice: invoice(), status: "needs_review", extractor: "heuristic", review: { reviewedAt: null, corrections: [] } }));
  assert.equal(await version(d.id), 2);
  assert.equal((await repo.getDocument(A, d.id))!.invoice!.lineItems.length, 3);

  const at = new Date().toISOString();
  const correction = { field: "total", from: 21, to: 22, at };
  await repo.updateDocuments(A, (docs) => {
    docs[0].invoice!.total = 22;
    docs[0].review = { reviewedAt: at, corrections: [correction] as never };
    docs[0].status = "ready";
  });
  assert.equal(await version(d.id), 3);
  const reviewed = (await repo.getDocument(A, d.id))!;
  assert.equal(reviewed.invoice!.total, 22);
  assert.deepEqual(reviewed.review, { reviewedAt: at, corrections: [correction] });

  await repo.updateDocuments(A, (docs) => Object.assign(docs[0], { invoice: null, review: undefined, status: "failed" }));
  assert.equal(await version(d.id), 4);
  assert.equal(await count("from public.invoices where document_id = $1", [d.id]), 0);
  assert.equal(await count("from public.invoice_line_items"), 0);
  const cleared = (await repo.getDocument(A, d.id))!;
  assert.equal(cleared.invoice, null);
  assert.equal(cleared.review, undefined);
});

test("updateDocuments: a status-only change is a conditional update that leaves the invoice rows alone", async () => {
  const d = doc({ invoice: invoice(), status: "needs_review" });
  await repo.insertDocument(d);
  const ids = async () => (await db.query<{ id: string }>("select id from public.invoice_line_items order by id")).rows;
  const before = await ids();
  const v = await version(d.id);
  const writes: string[] = [];
  hook = (w) => void writes.push(w);
  await repo.updateDocuments(A, (docs) => void (docs[0].status = "ready"));
  assert.deepEqual(writes, ["update documents"]);
  assert.equal(await version(d.id), v + 1);
  assert.deepEqual(await ids(), before);
  assert.equal((await repo.getDocument(A, d.id))!.status, "ready");
});

test("updateDocuments: nothing changed, nothing written", async () => {
  await repo.insertDocument(doc());
  const writes: string[] = [];
  hook = (w) => void writes.push(w);
  assert.equal(await repo.updateDocuments(A, (docs) => docs.length), 1);
  assert.deepEqual(writes, []);
});

test("updateDocuments: immutable upload fields are refused, not silently dropped", async () => {
  await repo.insertDocument(doc());
  await assert.rejects(repo.updateDocuments(A, (docs) => void (docs[0].fileName = "renamed.pdf")), code("validation"));
});

test("concurrent change before the save: fn re-runs on fresh data, both changes kept", async () => {
  const d = doc({ status: "queued" });
  await repo.insertDocument(d);
  let calls = 0;
  let raced = false;
  hook = async () => {
    if (raced) return;
    raced = true;
    await db.query("update public.documents set error = 'concurrent' where id = $1", [d.id]); // another writer wins
  };
  await repo.updateDocuments(A, (docs) => {
    calls++;
    docs[0].status = "processing";
  });
  assert.equal(calls, 2);
  const got = (await repo.getDocument(A, d.id))!;
  assert.equal(got.status, "processing");
  assert.equal(got.error, "concurrent");
  assert.equal(await version(d.id), 3); // the racer's bump and ours: exactly one each
});

test("a document that keeps changing: conflict after 3 attempts, the other writer's change stays", async () => {
  const d = doc({ invoice: invoice() });
  await repo.insertDocument(d);
  let n = 0;
  hook = async (w) => void (w.startsWith("rpc") && (await db.query("update public.documents set error = $2 where id = $1", [d.id, `w${++n}`])));
  await assert.rejects(repo.updateDocuments(A, (docs) => void (docs[0].invoice!.total = 99)), code("conflict"));
  assert.equal(n, 3);
  const got = (await repo.getDocument(A, d.id))!;
  assert.equal(got.invoice!.total, 21);
  assert.equal(got.error, "w3");
});

test("deleted while being saved: fn re-runs, sees no document, and returns", async () => {
  const d = doc({ status: "processing" });
  await repo.insertDocument(d);
  hook = async () => void (await db.query("delete from public.documents where id = $1", [d.id]));
  const r = await repo.updateDocuments(A, (docs) => {
    const x = docs.find((y) => y.id === d.id);
    if (!x) return "gone";
    x.status = "failed";
    return "set";
  });
  assert.equal(r, "gone");
});

test("multi-document update: saved in listing order; a failure after a save stops the batch (partial, documented)", async () => {
  const newer = doc({ createdAt: "2026-11-02T00:00:00.000Z", updatedAt: new Date().toISOString() });
  const older = doc({ createdAt: "2026-11-01T00:00:00.000Z", updatedAt: new Date().toISOString(), invoice: invoice() });
  await repo.insertDocument(older);
  await repo.insertDocument(newer);
  const writes: string[] = [];
  hook = async (w) => {
    writes.push(w);
    if (writes.length === 2) await db.query("delete from public.documents where id = $1", [older.id]);
  };
  await assert.rejects(
    repo.updateDocuments(A, (docs) => {
      for (const x of docs) x.status = "needs_review";
      docs.find((x) => x.id === older.id)!.invoice!.total = 5;
    }),
    code("not_found"),
  );
  assert.deepEqual(writes, ["update documents", "rpc save_document_state"]); // newer first, then older; no retry
  assert.equal((await repo.getDocument(A, newer.id))!.status, "needs_review"); // the first save stays
});

test("duplicate flags: revalidateAll via updateDocuments, and the bulk-delete two-step limitation", async () => {
  const one = doc({ invoice: invoice(), createdAt: "2026-11-01T00:00:00.000Z" });
  const two = doc({ invoice: invoice(), createdAt: "2026-11-02T00:00:00.000Z" });
  await repo.insertDocument(one);
  await repo.insertDocument(two);
  await repo.updateDocuments(A, (docs) => revalidateAll(docs, A));
  const dup = (d?: Doc) => !!d?.issues.some((i) => i.kind === "duplicate");
  assert.ok(dup(await repo.getDocument(A, one.id)) && dup(await repo.getDocument(A, two.id)));
  assert.equal((await repo.getDocument(A, two.id))!.status, "needs_review");

  await repo.addExport({ ...exp(A, new Date().toISOString()), docIds: [one.id] });
  assert.deepEqual(await repo.deleteDocuments(A, [one.id, randomUUID()]), [one.id]);
  assert.ok(dup(await repo.getDocument(A, two.id)), "flag remains until the separate re-check");
  await repo.updateDocuments(A, (docs) => revalidateAll(docs, A));
  assert.ok(!dup(await repo.getDocument(A, two.id)));

  assert.equal(await count("from public.invoices where document_id = $1", [one.id]), 0); // cascade
  assert.equal(await count("from public.invoice_line_items li join public.invoices i on i.id = li.invoice_id where i.document_id = $1", [one.id]), 0);
  assert.deepEqual((await repo.listExports(A))[0].docIds, [one.id]); // history outlives the document
});

// ---------- insert with invoice: cleanup after a failed save ----------

type Rpc = (fn: string, args: unknown) => Promise<unknown>;
/** Swap the RPC as the repository sees it; `real` runs the actual save_document_state on PGlite. */
const rpcAs = (fake: (real: () => Promise<unknown>) => Promise<unknown>) => {
  const base = client;
  client = () => {
    const c = base() as unknown as { from: unknown; rpc: Rpc };
    return { from: c.from, rpc: (fn: string, args: unknown) => fake(() => c.rpc(fn, args)) } as never;
  };
};
const unknownState = (c: string) => (e: unknown) => code(c)(e) && /unknown/.test((e as Error).message);

test("insert cleanup: a failed save removes the inserted row and reports the save's error", async () => {
  rpcAs(async () => ({ data: null, error: { code: "22023", message: "save_document_state: invalid invoice" } }));
  const d = doc({ invoice: invoice() });
  await assert.rejects(repo.insertDocument(d), (e) => code("validation")(e) && !/unknown/.test((e as Error).message));
  assert.equal(await count("from public.documents where id = $1", [d.id]), 0);
});

test("insert cleanup: a document changed by another writer before cleanup is kept", async (t) => {
  const logs = t.mock.method(console, "error", () => {});
  rpcAs(async () => ({ data: null, error: { message: "fetch failed" } }));
  const d = doc({ invoice: invoice() });
  hook = async (w) => void (w === "delete documents" && (await db.query("update public.documents set error = 'other writer' where id = $1", [d.id])));
  await assert.rejects(repo.insertDocument(d), unknownState("conflict"));
  const row = (await db.query<{ error: string; v: string }>("select error, version as v from public.documents where id = $1", [d.id])).rows;
  assert.deepEqual(row.map((r) => [r.error, Number(r.v)]), [["other writer", 2]]);
  assert.deepEqual(logs.mock.calls.map((c) => c.arguments[0]), ["[repo] insert_document cleanup skipped: document changed since insert"]);
});

test("insert cleanup: a save that committed but whose reply was lost is not deleted", async (t) => {
  t.mock.method(console, "error", () => {});
  rpcAs(async (real) => {
    await real();
    throw new Error("socket hang up"); // committed on the server, but the caller never hears back
  });
  const d = doc({ invoice: invoice() });
  await assert.rejects(repo.insertDocument(d), unknownState("conflict"));
  const got = await repo.getDocument(A, d.id);
  assert.deepEqual(got!.invoice!.lineItems.map((l) => l.description), ["first", "second", "third"]);
  assert.equal(await version(d.id), 2);
});

test("insert cleanup: a failed cleanup is logged safely and not reported as rolled back", async (t) => {
  const logs = t.mock.method(console, "error", () => {});
  rpcAs(async () => ({ data: null, error: { message: "fetch failed" } }));
  hook = (w) => {
    if (w === "delete documents") throw Object.assign(new Error("connection lost while deleting Acme INV-1"), { code: "08006" });
  };
  const d = doc({ invoice: invoice() });
  await assert.rejects(repo.insertDocument(d), unknownState("unavailable"));
  const lines = logs.mock.calls.map((c) => String(c.arguments[0]));
  assert.deepEqual(lines, ["[repo] insert_document_cleanup failed: unavailable (sqlstate 08006)"]);
  assert.equal(await count("from public.documents where id = $1", [d.id]), 1); // the partial row is left, and said so
});

test("insert cleanup: only the inserting owner's row is removed", async () => {
  const theirs = doc({ invoice: invoice() });
  await repo.insertDocument(theirs);
  const before = await version(theirs.id);
  rpcAs(async () => ({ data: null, error: { code: "22023" } }));
  const mine = doc({ userId: B, invoice: invoice() });
  await assert.rejects(repo.insertDocument(mine), code("validation"));
  assert.equal(await count("from public.documents where user_id = $1", [B]), 0);
  assert.equal(await version(theirs.id), before);
  assert.equal((await repo.getDocument(A, theirs.id))!.invoice!.lineItems.length, 3);
});

// ---------- ownership and ids ----------

test("owner isolation: B cannot list, get, update or delete A's documents", async () => {
  const d = doc({ invoice: invoice() });
  await repo.insertDocument(d);
  assert.deepEqual(await repo.listDocuments(B), []);
  assert.equal(await repo.getDocument(B, d.id), undefined);
  assert.equal(await repo.updateDocuments(B, (docs) => docs.length), 0);
  assert.deepEqual(await repo.deleteDocuments(B, [d.id]), []);
  assert.deepEqual(noTime(await repo.getDocument(A, d.id)), noTime(normalizeDoc(d)));
});

test("malformed ids and LOCAL_OWNER are refused before any query", async () => {
  const noDb = createSupabaseRepo(() => assert.fail("no query expected"));
  for (const owner of [LOCAL_OWNER, "", "A0000000-0000-4000-8000-00000000000A", "1; drop table x"]) {
    await assert.rejects(noDb.listDocuments(owner), code("validation"));
    await assert.rejects(noDb.getDocument(owner, randomUUID()), code("validation"));
    await assert.rejects(noDb.updateDocuments(owner, () => 0), code("validation"));
    await assert.rejects(noDb.deleteDocuments(owner, [randomUUID()]), code("validation"));
    await assert.rejects(noDb.listExports(owner), code("validation"));
    await assert.rejects(noDb.addExport(exp(owner, new Date().toISOString())), code("validation"));
    await assert.rejects(noDb.insertDocument(doc({ userId: owner })), code("validation"));
  }
  assert.equal(await repo.getDocument(A, "not-a-uuid"), undefined);
  assert.deepEqual(await repo.deleteDocuments(A, ["not-a-uuid", "' or 1=1 --"]), []);
});

test("database errors become safe RepoErrors (no SQL text)", async () => {
  const d = doc();
  await repo.insertDocument(d);
  const err = await repo.insertDocument(d).catch((e) => e);
  assert.ok(code("conflict")(err));
  assert.equal(err.sqlState, "23505");
  assert.doesNotMatch(JSON.stringify(err) + err.message, /duplicate key|documents_pkey|constraint/i);
  await assert.rejects(repo.insertDocument(doc({ pages: 0 })), code("validation"));
});

test("stale processing recovery touches only the requesting owner", async () => {
  const old = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const a = doc({ status: "processing", updatedAt: old });
  const b = doc({ userId: B, status: "queued", updatedAt: old });
  const fresh = doc({ status: "processing" });
  for (const d of [a, b, fresh]) await repo.insertDocument(d);
  const docs = await repo.listDocuments(A);
  assert.equal(docs.find((d) => d.id === a.id)!.status, "failed");
  assert.match(docs.find((d) => d.id === a.id)!.error!, /interrupted/);
  assert.equal(docs.find((d) => d.id === fresh.id)!.status, "processing");
  assert.equal((await db.query<{ status: string }>("select status from public.documents where id = $1", [b.id])).rows[0].status, "queued");
  assert.equal((await repo.getDocument(B, b.id))!.status, "failed"); // B's own read recovers B's
});

// ---------- pagination ----------

test("listing pages past the 1,000-row cap (documents and line items), even with a lower server cap", async () => {
  await db.query(`
    insert into public.documents (id, user_id, kind, file_name, storage_path, size_bytes, pages, status, created_at, updated_at)
    select u, $1::uuid, 'invoice', 'f' || g || '.pdf', $1::text || '/' || u || '.pdf', 1, 1, 'ready', now() - g * interval '1 second', now()
      from (select gen_random_uuid() u, g from generate_series(1, 1205) g) x`, [A]);
  await repo.insertDocument(doc({ userId: B }));
  const big = doc({ createdAt: new Date(Date.now() + 1000).toISOString(), invoice: invoice({ lineItems: Array.from({ length: 1100 }, (_, i) => line({ description: `L${i}` })) }) });
  await repo.insertDocument(big);

  for (const cap of [1000, 300]) {
    maxRows = cap;
    const docs = await repo.listDocuments(A);
    assert.equal(docs.length, 1206);
    assert.ok(docs.every((d) => d.userId === A));
    assert.equal(new Set(docs.map((d) => d.id)).size, 1206);
    assert.ok(docs.every((d, i) => i === 0 || docs[i - 1].createdAt >= d.createdAt), "newest first");
    assert.equal(docs[0].id, big.id);
    assert.deepEqual(docs[0].invoice!.lineItems.map((l) => l.description), Array.from({ length: 1100 }, (_, i) => `L${i}`));
    assert.equal((await repo.getDocument(A, big.id))!.invoice!.lineItems.length, 1100);
  }
});

// ---------- exports ----------

test("exports: newest first, ties by id, capped at 200 per owner, other owners untouched", async () => {
  const base = Date.UTC(2026, 10, 1);
  for (let i = 0; i < 3; i++) await repo.addExport(exp(B, new Date(base + i).toISOString()));
  const bBefore = await repo.listExports(B);
  for (let i = 0; i < 205; i++) await repo.addExport(exp(A, new Date(base + i * 1000).toISOString()));
  const list = await repo.listExports(A);
  assert.equal(list.length, 200);
  assert.equal(list[0].at, new Date(base + 204 * 1000).toISOString());
  assert.equal(list[199].at, new Date(base + 5 * 1000).toISOString());
  assert.ok(list.every((e) => e.userId === A && e.format === "csv" && e.docIds.length === 1));
  assert.deepEqual(await repo.listExports(B), bBefore);
  assert.equal(await count("from public.exports where user_id = $1", [A]), 200);

  const tie = new Date(base + 10_000_000).toISOString();
  const ids = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000003", "00000000-0000-4000-8000-000000000002"];
  for (const id of ids) await repo.addExport(exp(A, tie, id));
  assert.deepEqual((await repo.listExports(A)).slice(0, 3).map((e) => e.id), [...ids].sort().reverse());
  assert.equal((await repo.listExports(A)).length, 200);
});

// ---------- selection ----------

test("repository selection: JSON by default, Supabase only when asked, never a silent fallback", () => {
  assert.equal(selectRepo(), jsonRepo);
  assert.equal(selectRepo("json"), jsonRepo);
  const supa = selectRepo("supabase", "sb_secret_FAKE_test_value_123");
  assert.notEqual(supa, jsonRepo);
  assert.equal(typeof supa.updateDocuments, "function");
  assert.throws(() => selectRepo("supabase", undefined), (e) => code("config")(e) && /SUPABASE_SERVICE_ROLE_KEY is not set/.test((e as Error).message));
  assert.throws(() => selectRepo("supabase", "sb_publishable_FAKE"), code("config"));
  assert.throws(() => selectRepo("postgres"), (e) => code("config")(e) && /DATA_STORE must be/.test((e as Error).message));
});

test("tests are offline: fetch is blocked", async () => {
  await assert.rejects(fetch("https://abcdefghij.supabase.co/rest/v1/documents"), /Network access is blocked/);
});

// ---------- read consistency ----------

test("a save landing between line-item pages is re-read, never returned as a mixed invoice", async () => {
  maxRows = 2; // three line items: two pages
  const d = doc({ invoice: invoice() });
  await repo.insertDocument(d);
  const other = createSupabaseRepo(() => pgrest(db)); // a concurrent writer without hooks
  const relabel = (tag: string) => other.updateDocuments(A, (docs) => docs[0].invoice!.lineItems.forEach((l, i) => (l.description = `${tag}${i}`)));
  let pages = 0;
  let n = 0;
  selectHook = async (t) => {
    if (t === "invoice_line_items" && ++pages === 2 && n++ < 1) await relabel("new");
  };
  const seen = (x?: Doc) => x!.invoice!.lineItems.map((l) => l.description);
  assert.deepEqual(seen((await repo.listDocuments(A))[0]), ["new0", "new1", "new2"]);
  pages = 0; n = 0;
  selectHook = async (t) => {
    if (t === "invoice_line_items" && ++pages === 2 && n++ < 1) await relabel("get");
  };
  assert.deepEqual(seen(await repo.getDocument(A, d.id)), ["get0", "get1", "get2"]);

  let k = 0;
  selectHook = async (t) => void (t === "invoice_line_items" && (await relabel(`x${++k}-`)));
  await assert.rejects(repo.listDocuments(A), code("conflict")); // a document that never settles: bounded, then a safe error
});

test("a save landing between the document and invoice reads is re-read (status and invoice from one save)", async () => {
  const d = doc({ invoice: invoice(), status: "needs_review" });
  await repo.insertDocument(d);
  const other = createSupabaseRepo(() => pgrest(db));
  let n = 0;
  selectHook = async (t) => {
    if (t === "invoices" && n++ === 0)
      await other.updateDocuments(A, (docs) => Object.assign(docs[0], { status: "ready", invoice: { ...docs[0].invoice!, total: 777 } }));
  };
  const listed = (await repo.listDocuments(A))[0];
  assert.equal(listed.status, "ready");
  assert.equal(listed.invoice!.total, 777);
  n = 0;
  selectHook = async (t) => {
    if (t === "invoices" && n++ === 0)
      await other.updateDocuments(A, (docs) => Object.assign(docs[0], { status: "needs_review", invoice: { ...docs[0].invoice!, total: 555 } }));
  };
  const got = (await repo.getDocument(A, d.id))!;
  assert.deepEqual([got.status, got.invoice!.total], ["needs_review", 555]);
  assert.equal(n, 2, "read twice: once interrupted, once clean");
});

// ---------- concurrent extraction during reads ----------

test("loadAll: a burst of saves longer than 3 attempts is waited out, with a pause, and the snapshot is consistent", async () => {
  const d = doc({ invoice: invoice(), status: "needs_review" });
  await repo.insertDocument(d);
  let bumps = 0;
  let hit = false; // once per attempt: the paged invoices read runs twice (data page, then the empty page)
  selectHook = async (t) => {
    if (t === "invoice_line_items") hit = false;
    if (t === "invoices" && !hit && bumps < 4) {
      hit = true;
      await db.query("update public.documents set error = $2 where id = $1", [d.id, `e${++bumps}`]); // 4 attempts all interrupted
    }
  };
  const t0 = Date.now();
  const listed = (await repo.listDocuments(A))[0];
  assert.equal(bumps, 4);
  assert.equal(listed.error, "e4"); // the fifth read is the clean one, taken after the last save
  assert.equal(listed.invoice!.lineItems.length, 3);
  assert.ok(Date.now() - t0 >= 400, "pauses between attempts"); // 50 + 100 + 150 + 200 ms
});

test("loadAll: five attempts, then a safe conflict; no mixed snapshot is returned to avoid it", async () => {
  const d = doc({ invoice: invoice() });
  await repo.insertDocument(d);
  let reads = 0;
  let hit = false;
  selectHook = async (t) => {
    if (t === "invoice_line_items") hit = false;
    if (t === "invoices" && !hit) {
      hit = true;
      reads++;
      await db.query("update public.documents set error = $2 where id = $1", [d.id, `r${reads}`]);
    }
  };
  await assert.rejects(repo.listDocuments(A), code("conflict"));
  assert.equal(reads, 5);
});

test("write path keeps its own 3-attempt limit", async () => {
  const d = doc({ invoice: invoice() });
  await repo.insertDocument(d);
  let n = 0;
  hook = async (w) => void (w.startsWith("rpc") && (await db.query("update public.documents set error = $2 where id = $1", [d.id, `w${++n}`])));
  await assert.rejects(repo.updateDocuments(A, (docs) => void (docs[0].invoice!.total = 99)), code("conflict"));
  assert.equal(n, 3);
});

// ---------- listDocumentMeta ----------

test("listDocumentMeta: documents table only, owner-scoped, just the three fields, newest first", async () => {
  const older = doc({ fileName: "old.pdf", size: 11, createdAt: "2026-11-01T00:00:00.000Z", invoice: invoice() });
  const newer = doc({ fileName: "new.pdf", size: 22, createdAt: "2026-11-02T00:00:00.000Z" });
  const theirs = doc({ userId: B, fileName: "theirs.pdf", size: 33 });
  for (const d of [older, newer, theirs]) await repo.insertDocument(d);
  const tables: string[] = [];
  selectHook = (t) => void tables.push(t);
  const list = await repo.listDocumentMeta(A);
  assert.deepEqual(list, [
    { fileName: "new.pdf", size: 22, createdAt: "2026-11-02T00:00:00.000Z" },
    { fileName: "old.pdf", size: 11, createdAt: "2026-11-01T00:00:00.000Z" },
  ]);
  assert.ok(tables.length > 0 && tables.every((t) => t === "documents"), `only documents queried, got ${tables}`);
  assert.deepEqual(await repo.listDocumentMeta(B), [{ fileName: "theirs.pdf", size: 33, createdAt: theirs.createdAt }]);
  assert.deepEqual((await repo.listDocumentMeta(randomUUID())), []);
});

test("listDocumentMeta: never conflicts while documents change, writes nothing, and rejects bad owners", async () => {
  const d = doc({ invoice: invoice(), status: "queued" });
  await repo.insertDocument(d);
  const v = await version(d.id);
  let bumps = 0;
  selectHook = async (t) => void (t === "documents" && (await db.query("update public.documents set error = $2 where id = $1", [d.id, `c${++bumps}`])));
  assert.equal((await repo.listDocumentMeta(A)).length, 1); // listDocuments would be re-reading here
  assert.equal(await version(d.id), v + bumps); // our own bumps only: the read itself saved nothing
  const noDb = createSupabaseRepo(() => assert.fail("no query expected"));
  for (const owner of [LOCAL_OWNER, "", "1; drop table x"]) await assert.rejects(noDb.listDocumentMeta(owner), code("validation"));
});

test("listDocumentMeta: pages past the row cap", async () => {
  await db.query(`
    insert into public.documents (id, user_id, kind, file_name, storage_path, size_bytes, pages, status, created_at, updated_at)
    select u, $1::uuid, 'invoice', 'f' || g || '.pdf', $1::text || '/' || u || '.pdf', 1, 1, 'ready', now() - g * interval '1 second', now()
      from (select gen_random_uuid() u, g from generate_series(1, 1205) g) x`, [A]);
  maxRows = 300;
  assert.equal((await repo.listDocumentMeta(A)).length, 1205);
});

// ---------- single-document writes (updateDocumentsIn): never the owner's whole history ----------

test("updateDocumentsIn: every query is restricted to the listed documents; others' and unknown ids are absent", async () => {
  const mine = doc({ invoice: invoice() });
  const rest = [doc({ invoice: invoice({ supplierName: "Other" }) }), doc({ invoice: invoice() })];
  const theirs = doc({ userId: B, invoice: invoice() });
  for (const d of [mine, ...rest, theirs]) await repo.insertDocument(d);
  const before = await Promise.all([...rest, theirs].map((d) => version(d.id)));
  const selects: string[] = [];
  selectHook = (table, filtered) => void selects.push(`${table}: ${filtered.join(", ")}`);
  const writes: string[] = [];
  hook = (w) => void writes.push(w);

  const seen = await repo.updateDocumentsIn(A, [mine.id, theirs.id, randomUUID(), "not-a-uuid"], (docs) => {
    docs[0].invoice!.total = 99;
    docs[0].invoice!.lineItems.pop();
    return docs.map((d) => d.id);
  });
  assert.deepEqual(seen, [mine.id]);
  assert.deepEqual(writes, ["rpc save_document_state"]); // invoice and line items in one transaction
  // Regression guard: an unrestricted (whole-history) read would show up as a select without an `in` on its key.
  for (const s of selects) assert.match(s, /user_id =.*\b(id|document_id|invoice_id) in\b/, s);
  assert.ok(selects.some((s) => s.startsWith("invoice_line_items")));
  const got = (await repo.getDocument(A, mine.id))!;
  assert.deepEqual([got.invoice!.total, got.invoice!.lineItems.length], [99, 2]);
  assert.deepEqual(await Promise.all([...rest, theirs].map((d) => version(d.id))), before, "nothing else written");
  assert.equal(await repo.updateDocumentsIn(A, [theirs.id], (docs) => docs.length), 0, "another owner's document is never handed over");
  assert.equal(await repo.updateDocumentsIn(A, [], (docs) => docs.length), 0);
});

test("updateDocumentsIn: a concurrent save re-runs fn on fresh data; a version that keeps moving ends in conflict", async () => {
  const d = doc({ invoice: invoice() });
  await repo.insertDocument(d);
  let raced = false;
  hook = async () => {
    if (raced) return;
    raced = true;
    await db.query("update public.documents set error = 'concurrent' where id = $1", [d.id]);
  };
  let calls = 0;
  await repo.updateDocumentsIn(A, [d.id], (docs) => void (calls++, (docs[0].invoice!.total = 50)));
  assert.equal(calls, 2);
  const got = (await repo.getDocument(A, d.id))!;
  assert.deepEqual([got.invoice!.total, got.error], [50, "concurrent"]); // neither change lost

  hook = async (w) => void (w.startsWith("rpc") && (await db.query("update public.documents set error = 'again' where id = $1", [d.id])));
  await assert.rejects(repo.updateDocumentsIn(A, [d.id], (docs) => void (docs[0].invoice!.total = 1)), code("conflict"));
  assert.equal((await repo.getDocument(A, d.id))!.invoice!.total, 50);
});

test("updateDocumentsIn: a failing line item saves nothing of the document, invoice or items", async () => {
  const d = doc({ invoice: invoice() });
  await repo.insertDocument(d);
  const before = await repo.getDocument(A, d.id);
  const v = await version(d.id);
  await assert.rejects(repo.updateDocumentsIn(A, [d.id], (docs) => {
    docs[0].status = "needs_review";
    docs[0].invoice!.total = 7;
    docs[0].invoice!.lineItems[1].sourcePage = 0; // fails the table's positive-page check inside the RPC
  }));
  assert.deepEqual(await repo.getDocument(A, d.id), before);
  assert.equal(await version(d.id), v);
});

test("listInvoiceSuppliers and listFlagging: owner-scoped, invoices table and an issues containment filter only", async () => {
  const a1 = doc({ invoice: invoice() });
  const a2 = doc({ issues: [{ field: "invoiceNumber", kind: "duplicate", message: "dup", severity: "warning", relatedId: a1.id }] });
  const b1 = doc({ userId: B, invoice: invoice({ supplierName: "Theirs" }), issues: a2.issues });
  for (const d of [a1, a2, b1]) await repo.insertDocument(d);
  assert.deepEqual(await repo.listInvoiceSuppliers(A), [{ id: a1.id, supplierName: "Acme" }]);
  assert.deepEqual(await repo.listFlagging(A, a1.id), [a2.id]);
  assert.deepEqual(await repo.listFlagging(B, a1.id), [b1.id]);
  assert.deepEqual(await repo.listFlagging(A, "not-a-uuid"), []);
});

test("reading documents asks for each table once, and still pages when the server caps responses", async () => {
  for (let i = 0; i < 3; i++) await repo.insertDocument(doc({ fileName: `page-${i}.pdf` }));
  const seen: string[] = [];
  selectHook = (t) => void seen.push(t);
  const whole = await repo.listDocuments(A);
  assert.deepEqual(seen.sort(), ["documents", "documents", "documents", "invoice_line_items", "invoices"]); // stale check, rows, versions
  maxRows = 1;
  assert.deepEqual(await repo.listDocuments(A), whole);
});

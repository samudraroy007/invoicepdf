// public.exports and public.save_document_state on the real migrations (PGlite). Inputs come from lib/repo/mappers.ts,
// the way the future Postgres repository will call them. Not a test against a real Supabase project.
import assert from "node:assert/strict";
import { before, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { docToRows, normalizeDoc, rowsToDoc, type DocumentRow, type InvoiceRow, type LineItemRow } from "../lib/repo/mappers.ts";
import { emptyInvoice, type Doc, type Invoice, type LineItem } from "../lib/schema.ts";
import { asService, asUser, migrate } from "./pglite.ts";

const db = new PGlite();
const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
let n = 0;
const newId = () => `00000000-0000-4000-9000-${String(++n).padStart(12, "0")}`;
const svc = <T>(sql: string, params: unknown[] = []) => asService<T>(db, sql, params);
const as = <T>(user: string | null, sql: string, params: unknown[] = []) => asUser<T>(db, user, sql, params);
const denied = (p: Promise<unknown>) => assert.rejects(p, /permission denied/);
const sqlState = (code: string) => (e: unknown) => (e as { code?: string }).code === code;

before(async () => {
  await migrate(db);
  await db.query("insert into auth.users (id, email) values ($1, 'a@example.com'), ($2, 'b@example.com')", [A, B]);
});

const line = (o: Partial<LineItem> = {}): LineItem => ({
  description: "Widget", sku: "W-1", quantity: 2, unit: "pcs", unitPrice: 10.5, discount: null, taxRate: 18,
  taxAmount: 3.78, lineTotal: 24.78, sourcePage: 1, hsnCode: null, ...o,
});
const invoice = (o: Partial<Invoice> = {}): Invoice => ({
  ...emptyInvoice(), supplierName: "Acme", invoiceNumber: "INV-1", invoiceDate: "2026-11-01", currency: "INR",
  subtotal: 21, discount: 0, taxAmount: 3.78, total: 24.78, amountPaid: 0, amountDue: 24.78,
  lineItems: [line()], uncertainFields: ["dueDate"], ...o,
});
const at = (m: number) => new Date(Date.UTC(2026, 10, 20, 9, m)).toISOString();
const doc = (o: Partial<Doc> = {}): Doc => ({
  id: newId(), userId: A, fileName: "invoice.pdf", size: 1000, pages: 2, status: "queued", extractor: null, error: null,
  invoice: null, issues: [], quality: { kind: "digital", scannedPages: [], warnings: [], acknowledgedAt: null },
  createdAt: at(0), updatedAt: at(0), expiresAt: at(9), ...o,
});

/** An uploaded document: the plain insert the repository does before any extraction. */
async function upload(d: Doc) {
  const { document } = docToRows(d);
  const cols = Object.keys(document);
  await svc(`insert into public.documents (${cols}) values (${cols.map((_, i) => `$${i + 1}`)})`, Object.values(document));
  return d;
}

type Result = { outcome: string; current_version: number | string | null };
type Override = { userId?: string; documentId?: string; invoice?: unknown; lineItems?: unknown; issues?: unknown };
const json = (v: unknown) => (v === null || v === undefined ? null : JSON.stringify(v));

/** Calls the RPC with docToRows output, as the repository will. Overrides send raw, possibly invalid, input. */
async function save(d: Doc, expected: number, o: Override = {}) {
  const r = docToRows(d);
  const { rows } = await svc<Result>("select * from public.save_document_state($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)", [
    o.userId ?? r.document.user_id, o.documentId ?? r.document.id, expected,
    r.document.status, r.document.extractor, r.document.error, json("issues" in o ? o.issues : r.document.issues), json(r.document.quality),
    json("invoice" in o ? o.invoice : r.invoice), json("lineItems" in o ? o.lineItems : r.lineItems),
  ]);
  return { outcome: rows[0].outcome, version: rows[0].current_version === null ? null : Number(rows[0].current_version) };
}

async function load(id: string) {
  const d = (await svc<DocumentRow>("select * from public.documents where id = $1", [id])).rows[0];
  const inv = (await svc<InvoiceRow>("select * from public.invoices where document_id = $1", [id])).rows[0] ?? null;
  const items = inv ? (await svc<LineItemRow>("select * from public.invoice_line_items where invoice_id = $1", [inv.id])).rows : [];
  return { doc: rowsToDoc(d, inv, items), version: Number(d.version), invoiceId: inv?.id ?? null };
}
const counts = async (id: string) => ({
  invoices: (await svc<{ n: number }>("select count(*)::int as n from public.invoices where document_id = $1", [id])).rows[0].n,
  items: (await svc<{ n: number }>("select count(*)::int as n from public.invoice_line_items li join public.invoices i on i.id = li.invoice_id where i.document_id = $1", [id])).rows[0].n,
});
/** The saved state, ignoring updated_at (the database sets it to now() on every update). */
const state = (d: Doc) => ({ ...normalizeDoc(d), updatedAt: "" });
const loaded = async (id: string) => ({ ...(await load(id)).doc, updatedAt: "" });

// ---------- exports ----------

const putExport = (user: string, format: string, ids: string[] | string) =>
  svc<{ id: string }>("insert into public.exports (user_id, format, document_ids) values ($1, $2, $3::uuid[]) returning id", [user, format, ids]);

test("exports: service_role inserts and lists newest first; invalid formats and id lists are rejected", async () => {
  const d1 = newId(), d2 = newId();
  await putExport(A, "xlsx", [d1, d2]);
  await svc("insert into public.exports (user_id, format, document_ids, created_at) values ($1, 'csv', $2::uuid[], now() + interval '1 minute')", [A, [d2]]);
  const { rows } = await svc<{ format: string; document_ids: string[] }>("select format, document_ids from public.exports where user_id = $1 order by created_at desc", [A]);
  assert.deepEqual(rows.map((r) => [r.format, r.document_ids]), [["csv", [d2]], ["xlsx", [d1, d2]]]);

  for (const f of ["pdf", "XLSX", ""]) await assert.rejects(putExport(A, f, [d1]), /exports_format_check/);
  await assert.rejects(putExport(A, "csv", []), /exports_document_ids_check/);
  await assert.rejects(putExport(A, "csv", `{${d1},NULL}`), /exports_document_ids_check/);
  await assert.rejects(putExport(newId(), "csv", [d1]), /foreign key/, "owner must be a real user");
  await denied(svc("update public.exports set format = 'csv'"));
  await svc("delete from public.exports where user_id = $1 and format = 'csv'", [A]); // history trim
});

test("exports: RLS shows each user only their own; browser roles can't write; anon sees nothing", async () => {
  const { id } = (await putExport(B, "csv", [newId()])).rows[0];
  const mine = async (u: string) => (await as<{ user_id: string }>(u, "select user_id from public.exports")).rows.map((r) => r.user_id);
  assert.ok((await mine(A)).length > 0 && (await mine(A)).every((u) => u === A));
  assert.deepEqual(await mine(B), [B]);
  assert.equal((await as(A, "select 1 from public.exports where id = $1", [id])).rows.length, 0);
  await denied(as(null, "select 1 from public.exports"));
  for (const u of [A, null]) {
    await denied(as(u, "insert into public.exports (user_id, format, document_ids) values ($1, 'csv', $2::uuid[])", [A, [newId()]]));
    await denied(as(u, "update public.exports set format = 'xlsx'"));
    await denied(as(u, "delete from public.exports"));
  }
});

test("exports: history remains after the exported document is deleted", async () => {
  const d = await upload(doc());
  const { id } = (await putExport(A, "xlsx", [d.id])).rows[0];
  await svc("delete from public.documents where id = $1", [d.id]);
  const { rows } = await svc<{ document_ids: string[] }>("select document_ids from public.exports where id = $1", [id]);
  assert.deepEqual(rows[0].document_ids, [d.id]);
});

// ---------- save_document_state ----------

test("save creates the invoice and line items, bumps version exactly once, and round-trips", async () => {
  const d = await upload(doc());
  assert.equal((await load(d.id)).version, 1);
  const extracted = { ...d, status: "needs_review" as const, extractor: "claude" as const, invoice: invoice({ lineItems: [line(), line({ description: "Second", sourcePage: 2 })] }), review: { reviewedAt: null, corrections: [] } };
  assert.deepEqual(await save(extracted, 1), { outcome: "saved", version: 2 });
  const back = await load(d.id);
  assert.equal(back.version, 2);
  assert.deepEqual({ ...back.doc, updatedAt: "" }, state(extracted));
  assert.deepEqual(await counts(d.id), { invoices: 1, items: 2 });
  assert.ok(Date.parse(back.doc.updatedAt) > Date.parse(d.updatedAt), "updated_at set by the database");

  // A save with nothing changed is still one update: exactly one more version.
  assert.deepEqual(await save(extracted, 2), { outcome: "saved", version: 3 });
});

test("save replaces line items atomically and keeps the invoice row; review metadata is stored", async () => {
  const d = await upload(doc());
  const first = { ...d, status: "needs_review" as const, invoice: invoice({ lineItems: [line({ description: "a" }), line({ description: "b" }), line({ description: "c" })] }) };
  await save(first, 1);
  const { invoiceId } = await load(d.id);
  const reviewed = { ...first, status: "ready" as const, invoice: invoice({ total: 30, lineItems: [line({ description: "only" })] }),
    review: { reviewedAt: at(9), corrections: [{ field: "total", from: 24.78, to: 30, at: at(8) }] } };
  assert.deepEqual(await save(reviewed, 2), { outcome: "saved", version: 3 });
  const back = await load(d.id);
  assert.equal(back.invoiceId, invoiceId, "same invoice row, updated in place");
  assert.deepEqual({ ...back.doc, updatedAt: "" }, state(reviewed));
  assert.deepEqual(await counts(d.id), { invoices: 1, items: 1 });
});

test("save without an invoice removes the invoice, its line items and its review metadata", async () => {
  const d = await upload(doc());
  await save({ ...d, status: "ready", invoice: invoice(), review: { reviewedAt: at(5), corrections: [{ field: "total", from: 1, to: 2, at: at(4) }] } }, 1);
  assert.deepEqual(await counts(d.id), { invoices: 1, items: 1 });

  // Reprocess found nothing: the pipeline clears invoice and review together (a stale review is not even sent).
  const failed = { ...d, status: "failed" as const, extractor: "heuristic" as const, error: "No invoice values could be read from this PDF.", invoice: null, review: { reviewedAt: at(5), corrections: [] } };
  assert.deepEqual(await save(failed, 2), { outcome: "saved", version: 3 });
  assert.deepEqual(await counts(d.id), { invoices: 0, items: 0 });
  const back = (await load(d.id)).doc;
  assert.equal(back.invoice, null);
  assert.equal(back.review, undefined);

  // A later extraction starts with a clean review: nothing from the deleted row comes back.
  await save({ ...d, status: "needs_review", invoice: invoice() }, 3);
  assert.deepEqual((await load(d.id)).doc.review, { reviewedAt: null, corrections: [] });
});

test("zero stays zero and null stays null through the RPC", async () => {
  const d = await upload(doc());
  const inv = invoice({
    subtotal: 0, discount: 0, taxAmount: null, total: 0, amountPaid: null, amountDue: 0, supplierName: null, notes: "",
    uncertainFields: [],
    lineItems: [line({ quantity: 0, unitPrice: 0, discount: null, taxRate: 0, taxAmount: null, lineTotal: 0, sourcePage: null, description: null })],
  });
  await save({ ...d, status: "needs_review", invoice: inv, quality: null }, 1);
  const back = (await load(d.id)).doc;
  assert.deepEqual(back.invoice, inv);
  assert.equal(back.quality, null);
  const { rows } = await svc<{ total: string | null; amount_paid: string | null; tax_rate: string | null; source_page: number | null }>(
    "select i.total, i.amount_paid, li.tax_rate, li.source_page from public.invoices i join public.invoice_line_items li on li.invoice_id = i.id where i.document_id = $1", [d.id]);
  assert.deepEqual(rows[0], { total: "0", amount_paid: null, tax_rate: "0", source_page: null });
});

test("wrong owner and missing document both give not_found and change nothing", async () => {
  const d = await upload(doc({ userId: A }));
  const attempt = { ...d, status: "ready" as const, invoice: invoice() };
  assert.deepEqual(await save(attempt, 1, { userId: B, invoice: { ...docToRows(attempt).invoice, user_id: B }, lineItems: docToRows(attempt).lineItems.map((l) => ({ ...l, user_id: B })) }), { outcome: "not_found", version: null });
  assert.deepEqual(await save(doc(), 1), { outcome: "not_found", version: null }, "never uploaded");
  const back = await load(d.id);
  assert.equal(back.version, 1);
  assert.deepEqual(await counts(d.id), { invoices: 0, items: 0 });

  // A bank-statement document is not an invoice document.
  const bank = newId();
  await svc("insert into public.documents (id, user_id, kind, file_name, storage_path, size_bytes, pages) values ($1::uuid, $2::uuid, 'bank_statement', 'b.pdf', $2::text || '/' || $1::text || '.pdf', 1, 1)", [bank, A]);
  assert.deepEqual(await save(doc({ id: bank, status: "ready", invoice: invoice() }), 1), { outcome: "not_found", version: null });
});

test("stale version gives version_conflict with the stored version and changes nothing", async () => {
  const d = await upload(doc());
  await save({ ...d, status: "needs_review", invoice: invoice() }, 1);
  const before = await loaded(d.id);
  assert.deepEqual(await save({ ...d, status: "failed", invoice: null }, 1), { outcome: "version_conflict", version: 2 });
  assert.deepEqual(await save({ ...d, status: "failed", invoice: null }, 7), { outcome: "version_conflict", version: 2 });
  assert.deepEqual(await loaded(d.id), before);
  assert.equal((await load(d.id)).version, 2);
});

test("a failing line item rolls back the document and invoice changes too", async () => {
  const d = await upload(doc());
  await save({ ...d, status: "needs_review", extractor: "claude", invoice: invoice() }, 1);
  const before = await load(d.id);
  const next = { ...d, status: "ready" as const, error: "changed", invoice: invoice({ supplierName: "Changed Ltd", lineItems: [line(), line()] }) };
  const rows = docToRows(next);
  const bad = rows.lineItems.map((l, i) => (i === 1 ? { ...l, source_page: 0 } : l)); // passes the shape check, fails the table check
  await assert.rejects(save(next, before.version, { lineItems: bad }), /invoice_line_items_source_page_check/);
  const after = await load(d.id);
  assert.deepEqual(after, before, "document (version included), invoice and line items all unchanged");
  // ...and the same save with valid input then succeeds on the unchanged version.
  assert.equal((await save(next, before.version)).outcome, "saved");
});

test("database constraints still apply: status, extractor, positive source page, corrections", async () => {
  const d = await upload(doc());
  await assert.rejects(save({ ...d, status: "archived" as Doc["status"] }, 1), /documents_status_check/);
  await assert.rejects(save({ ...d, extractor: "gpt" as Doc["extractor"] }, 1), /documents_extractor_check/);
  const r = docToRows({ ...d, invoice: invoice() });
  for (const p of [0, -1]) await assert.rejects(save(d, 1, { invoice: r.invoice, lineItems: [{ ...r.lineItems[0], source_page: p }] }), /source_page_check/);
  await assert.rejects(save(d, 1, { invoice: r.invoice, lineItems: [{ ...r.lineItems[0], source_page: 1.5 }] }), /integer/);
  await assert.rejects(save(d, 1, { invoice: { ...r.invoice, corrections: Array.from({ length: 501 }, () => ({})) }, lineItems: [] }), /invoices_corrections_array_max_500/);
  assert.equal((await load(d.id)).version, 1);
});

test("malformed input is refused with a fixed message and SQLSTATE 22023 / 22004", async () => {
  const d = await upload(doc());
  const r = docToRows({ ...d, invoice: invoice({ lineItems: [line(), line()] }) });
  const inv = r.invoice!;
  const missingTotal = Object.fromEntries(Object.entries(inv).filter(([k]) => k !== "total"));
  const bad: [string, Override][] = [
    ["unknown invoice key", { invoice: { ...inv, id: newId() } }],
    ["missing invoice key", { invoice: missingTotal }],
    ["number sent as a string", { invoice: { ...inv, total: "0" } }],
    ["text sent as a number", { invoice: { ...inv, notes: 5 } }],
    ["array column null", { invoice: { ...inv, uncertain_fields: null } }],
    ["invoice of another user", { invoice: { ...inv, user_id: B } }],
    ["invoice of another document", { invoice: { ...inv, document_id: newId() } }],
    ["invoice not an object", { invoice: [inv] }],
    ["line items not an array", { invoice: inv, lineItems: r.lineItems[0] }],
    ["line items missing", { invoice: inv, lineItems: null }],
    ["line item of another user", { invoice: inv, lineItems: [{ ...r.lineItems[0], user_id: B }] }],
    ["positions out of order", { invoice: inv, lineItems: [r.lineItems[1], r.lineItems[0]] }],
    ["negative position", { invoice: inv, lineItems: [{ ...r.lineItems[0], position: -1 }] }],
    ["invoice_id supplied by caller", { invoice: inv, lineItems: [{ ...r.lineItems[0], invoice_id: newId() }] }],
    ["line items without an invoice", { invoice: null, lineItems: r.lineItems }],
    ["issues not an array", { issues: { field: "x" } }],
  ];
  for (const [what, o] of bad)
    await assert.rejects(save(d, 1, o), (e: Error & { code?: string }) => {
      assert.equal(e.code, "22023", what);
      assert.match(e.message, /^save_document_state: invalid (invoice|document state)$/, what);
      return true;
    });
  await assert.rejects(svc("select * from public.save_document_state($1, $2, null, 'queued', null, null, '[]', null, null, null)", [A, d.id]), sqlState("22004"));
  // JSON null and SQL null are the same "no invoice / no quality".
  assert.equal((await svc<Result>("select * from public.save_document_state($1, $2, 1, 'failed', null, null, '[]', 'null', 'null', 'null')", [A, d.id])).rows[0].outcome, "saved");
  assert.equal((await load(d.id)).doc.quality, null);
});

test("only service_role can execute the functions; browser roles and PUBLIC cannot", async () => {
  await db.exec("create role someone nologin");
  const fns = ["public.save_document_state(uuid, uuid, bigint, text, text, text, jsonb, jsonb, jsonb, jsonb)", "public.jsonb_has_shape(jsonb, jsonb)"];
  for (const fn of fns)
    for (const [role, ok] of [["service_role", true], ["authenticated", false], ["anon", false], ["someone", false]] as const)
      assert.equal((await db.query<{ ok: boolean }>("select has_function_privilege($1, $2, 'EXECUTE') as ok", [role, fn])).rows[0].ok, ok, `${role} ${fn}`);
  const d = await upload(doc());
  for (const u of [A, null]) {
    await denied(as(u, "select * from public.save_document_state($1, $2, 1, 'failed', null, null, '[]', null, null, null)", [A, d.id]));
    await denied(as(u, "select public.jsonb_has_shape('{}', '{}')"));
  }
  assert.equal((await load(d.id)).version, 1);
  const { rows } = await db.query<{ prosecdef: boolean; proconfig: string[] }>("select prosecdef, proconfig from pg_proc where proname in ('save_document_state', 'jsonb_has_shape')");
  assert.deepEqual(rows.map((r) => [r.prosecdef, r.proconfig]), [[false, ['search_path=""']], [false, ['search_path=""']]], "security invoker, empty search_path");
});

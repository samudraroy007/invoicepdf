// Round trips app Docs through the real migrations on PGlite, as service_role, using lib/repo/mappers.ts.
// Compares normalized application objects, never raw rows. Not a test against a real Supabase project.
import assert from "node:assert/strict";
import { before, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { migrate } from "./pglite.ts";
import { LOCAL_OWNER } from "../lib/owner.ts";
import { docToRows, normalizeDoc, rowsToDoc, type DocumentRow, type InvoiceRow, type LineItemRow } from "../lib/repo/mappers.ts";
import { dropInvalidPages, emptyInvoice, type Doc, type Invoice, type LineItem } from "../lib/schema.ts";

const db = new PGlite();
const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
let n = 0;
const newId = () => `00000000-0000-4000-9000-${String(++n).padStart(12, "0")}`;

before(async () => {
  await migrate(db);
  await db.query("insert into auth.users (id, email) values ($1, 'a@example.com'), ($2, 'b@example.com')", [A, B]);
});

/** Runs as service_role, the role the server-side repository will use. */
const svc = <T>(sql: string, params: unknown[] = []) =>
  db.transaction(async (tx) => {
    await tx.exec("set local role service_role");
    return tx.query<T>(sql, params);
  });

async function insert(table: string, row: object) {
  const cols = Object.keys(row);
  const sql = `insert into public.${table} (${cols.join(", ")}) values (${cols.map((_, i) => `$${i + 1}`).join(", ")}) returning *`;
  return (await svc<{ id: string }>(sql, Object.values(row))).rows[0];
}

// Test-only writer/reader. The real repository is a later step.
async function save(doc: Doc) {
  const { document, invoice, lineItems } = docToRows(doc);
  await insert("documents", document);
  if (!invoice) return;
  const { id } = await insert("invoices", invoice);
  for (const li of lineItems) await insert("invoice_line_items", { ...li, invoice_id: id });
}

async function load(id: string) {
  const d = (await svc<DocumentRow>("select * from public.documents where id = $1", [id])).rows[0];
  const inv = (await svc<InvoiceRow>("select * from public.invoices where document_id = $1", [id])).rows[0] ?? null;
  // Deliberately reversed: the mapper, not the query, guarantees line-item order.
  const items = inv ? (await svc<LineItemRow>("select * from public.invoice_line_items where invoice_id = $1 order by position desc", [inv.id])).rows : [];
  return rowsToDoc(d, inv, items);
}

async function roundTrip(doc: Doc) {
  await save(doc);
  const back = await load(doc.id);
  assert.deepEqual(back, normalizeDoc(doc));
  return back;
}

const at = (m: number) => new Date(Date.UTC(2026, 10, 20, 9, m)).toISOString();
const line = (o: Partial<LineItem> = {}): LineItem => ({
  description: "Widget", sku: "W-1", quantity: 2, unit: "pcs", unitPrice: 10.5, discount: null, taxRate: 18,
  taxAmount: 3.78, lineTotal: 24.78, sourcePage: 1, hsnCode: null, ...o,
});
const invoice = (o: Partial<Invoice> = {}): Invoice => ({
  ...emptyInvoice(),
  supplierName: "Acme Supplies Pvt Ltd", supplierAddress: "12 MG Road\nBengaluru", supplierTaxId: "29ABCDE1234F1Z5",
  customerName: "Globex", customerAddress: "1 Main St", customerTaxId: null,
  invoiceNumber: "INV-0042", invoiceDate: "2026-11-01", dueDate: "2026-12-01", currency: "INR",
  poNumber: "PO-7", paymentTerms: "Net 30", subtotal: 21, discount: 0, taxAmount: 3.78, total: 24.78,
  amountPaid: 0, amountDue: 24.78, bankDetails: "HDFC 0001", notes: "Thanks",
  lineItems: [line()], uncertainFields: ["dueDate"], ...o,
});
const doc = (o: Partial<Doc> = {}): Doc => ({
  id: newId(), userId: A, fileName: "invoice.pdf", size: 52_431, pages: 2, status: "ready", extractor: "claude",
  error: null, invoice: invoice(), issues: [], quality: { kind: "digital", scannedPages: [], warnings: [], acknowledgedAt: null },
  review: { reviewedAt: null, corrections: [] }, createdAt: at(0), updatedAt: at(5), expiresAt: at(9), ...o,
});
/** db.json documents omit optional keys rather than storing undefined. */
const without = (d: Doc, ...keys: (keyof Doc)[]) => Object.fromEntries(Object.entries(d).filter(([k]) => !keys.includes(k as keyof Doc))) as Doc;

test("complete invoice document round-trips losslessly", async () => {
  const d = doc();
  assert.deepEqual(normalizeDoc(d), d, "already canonical");
  assert.deepEqual(await roundTrip(d), d);
  const { storage_path, version, kind } = (await svc<DocumentRow>("select * from public.documents where id = $1", [d.id])).rows[0];
  assert.equal(storage_path, `${A}/${d.id}.pdf`);
  assert.equal(kind, "invoice");
  assert.equal(Number(version), 1);
  assert.equal("version" in docToRows(d).document, false, "the app never writes version");
});

test("failed document with no invoice row", async () => {
  const d = without(doc({ status: "failed", extractor: "heuristic", invoice: null, error: "No invoice values could be read from this PDF." }), "review");
  const back = await roundTrip(d);
  assert.deepEqual(back, d);
  assert.equal((await svc("select 1 from public.invoices where document_id = $1", [d.id])).rows.length, 0);
});

test("legacy stale review without an invoice is not written, and that is reported", async () => {
  const d = doc({ status: "failed", invoice: null, review: { reviewedAt: at(9), corrections: [{ field: "total", from: 1, to: 2, at: at(8) }] } });
  assert.equal(docToRows(d).reviewDropped, true);
  assert.equal((await roundTrip(d)).review, undefined);
  assert.equal(docToRows(doc({ invoice: null, review: { reviewedAt: null, corrections: [] } })).reviewDropped, false, "empty review: nothing lost");
  assert.equal(docToRows(doc()).reviewDropped, false);
});

test("pages, size and source page must be positive, with errors that name the field", async () => {
  for (const v of [0, -1, -0.5]) {
    assert.throws(() => docToRows(doc({ pages: v })), /^Error: pages must be (greater than 0|an integer), got -?[\d.]+$/);
    assert.throws(() => docToRows(doc({ size: v })), /^Error: size must be (greater than 0|an integer), got -?[\d.]+$/);
    assert.throws(() => docToRows(doc({ invoice: invoice({ lineItems: [line(), line({ sourcePage: v })] }) })),
      /^Error: lineItems\[1\]\.sourcePage must be (greater than 0|an integer), got -?[\d.]+$/);
  }
  // Each check matches the database constraint it stands in front of.
  const ok = docToRows(doc());
  await assert.rejects(insert("documents", { ...ok.document, pages: 0 }), /documents_pages_check/);
  await assert.rejects(insert("documents", { ...ok.document, size_bytes: 0 }), /documents_size_bytes_check/);
  assert.equal(docToRows(doc({ pages: 1, size: 1, invoice: invoice({ lineItems: [line({ sourcePage: 1 }), line({ sourcePage: null })] }) })).lineItems[1].source_page, null);
});

test("extractor page cleanup always yields source pages the mapper and database accept", async () => {
  const raw = [1, 7, 0, -3, 0.5, NaN, Infinity, null].map((sourcePage) => line({ sourcePage }));
  const d = doc({ invoice: dropInvalidPages(invoice({ lineItems: raw })) });
  assert.deepEqual(docToRows(d).lineItems.map((l) => l.source_page), [1, 7, null, null, null, null, null, null]);
  await roundTrip(d);
});

test("lone UTF-16 surrogates become U+FFFD before Postgres sees them; valid pairs are untouched", async () => {
  // Without the mapper: text silently becomes U+FFFD (lossy, unreported) and jsonb refuses the escape.
  assert.equal((await svc<{ t: string }>("select $1::text as t", ["a\uD800b"])).rows[0].t, "a�b");
  await assert.rejects(svc("select $1::jsonb", [JSON.stringify({ a: "\uDC00" })]), /surrogate|Unicode|invalid input syntax for type json/i);

  const d = doc({
    fileName: "inv\uD800.pdf",
    issues: [{ field: "notes", message: "lone low \uDC00 end", severity: "warning" }],
    invoice: invoice({ supplierName: "Acme 🧾 \uD83D", notes: "joined?\uD83D\u0000\uDE00", lineItems: [line({ description: "􏿿 ok" })] }),
    review: { reviewedAt: null, corrections: [{ field: "notes", from: "\uD800", to: "x", at: at(1) }] },
  });
  const rows = docToRows(d);
  assert.equal(rows.surrogatesReplaced, true);
  assert.equal(rows.nulRemoved, true);
  assert.equal(docToRows(doc()).surrogatesReplaced, false);
  const back = await roundTrip(d);
  assert.equal(back.fileName, "inv�.pdf");
  assert.equal(back.issues[0].message, "lone low � end");
  assert.equal(back.invoice!.supplierName, "Acme 🧾 �");
  assert.equal(back.invoice!.notes, "joined?��", "removing the NUL must not fuse the halves into 😀");
  assert.equal(back.invoice!.lineItems[0].description, "􏿿 ok");
  assert.equal(back.review!.corrections[0].from, "�");
  assert.ok(JSON.stringify(back).isWellFormed());
});

test("held document keeps its quality warnings and null extractor", async () => {
  const d = without(doc({
    status: "on_hold", extractor: null, invoice: null,
    quality: { kind: "scanned", scannedPages: [1, 2], acknowledgedAt: null, warnings: [
      { code: "blurry", level: "warning", message: "Page 2 looks blurry.", pages: [2] },
      { code: "scanned", level: "note", message: "Scanned pages.", pages: [1, 2] },
    ] },
  }), "review");
  assert.deepEqual(await roundTrip(d), d);
});

test("quality and validation issues survive jsonb, including optional fields", async () => {
  const d = doc({
    status: "needs_review",
    quality: { kind: "mixed", scannedPages: [3], warnings: [{ code: "handwriting", level: "warning", message: "Ink", pages: [3] }], acknowledgedAt: at(2) },
    issues: [
      { field: "total", message: "Line items don't add up", severity: "error", kind: "mismatch", page: null },
      { field: "invoiceNumber", message: "Possible duplicate", severity: "warning", kind: "duplicate", relatedId: newId() },
      { field: "dueDate", message: "Uncertain", severity: "warning", page: 2 },
    ],
  });
  assert.deepEqual(await roundTrip(d), d);
});

test("legacy document without quality reads back as quality: null", async () => {
  const d = without(doc(), "quality");
  assert.equal((await roundTrip(d)).quality, null);
});

test("multiple line items keep their order", async () => {
  const items = ["first", "second", "third", "fourth", "fifth"].map((description, i) => line({ description, sourcePage: i + 1 }));
  const d = doc({ invoice: invoice({ lineItems: items }) });
  const back = await roundTrip(d);
  assert.deepEqual(back.invoice!.lineItems.map((l) => l.description), ["first", "second", "third", "fourth", "fifth"]);
  const positions = (await svc<{ position: number }>("select position from public.invoice_line_items li join public.invoices i on i.id = li.invoice_id where i.document_id = $1 order by position", [d.id])).rows;
  assert.deepEqual(positions.map((r) => r.position), [0, 1, 2, 3, 4]);
});

test("empty invoice: no line items, all nulls, empty uncertain fields", async () => {
  const d = doc({ status: "needs_review", invoice: emptyInvoice() });
  assert.deepEqual(await roundTrip(d), d);
});

test("zero is never confused with null; decimals keep their value", async () => {
  const d = doc({ invoice: invoice({
    subtotal: 0, discount: 0, taxAmount: null, total: 0, amountPaid: null, amountDue: 0,
    lineItems: [
      line({ quantity: 0, unitPrice: 0, discount: null, taxRate: 0, taxAmount: null, lineTotal: 0, sourcePage: null }),
      line({ quantity: 1.333, unitPrice: 0.1 + 0.2, taxRate: 12.5, lineTotal: 1234567.891, discount: -5 }),
    ],
  }) });
  const back = await roundTrip(d);
  assert.deepEqual(back, d);
  const inv = back.invoice!;
  assert.deepEqual([inv.subtotal, inv.discount, inv.taxAmount, inv.total, inv.amountPaid, inv.amountDue], [0, 0, null, 0, null, 0]);
  assert.deepEqual(inv.lineItems[0], line({ quantity: 0, unitPrice: 0, discount: null, taxRate: 0, taxAmount: null, lineTotal: 0, sourcePage: null }));
  assert.equal(inv.lineItems[1].unitPrice, 0.30000000000000004);
});

test("missing review metadata reads back as not reviewed, no corrections", async () => {
  const d = without(doc({ status: "needs_review" }), "review");
  const back = await roundTrip(d);
  assert.deepEqual(back.review, { reviewedAt: null, corrections: [] });
  assert.deepEqual(without(back, "review"), d);
});

test("corrections and reviewed timestamp round-trip", async () => {
  const corrections = [
    { field: "total", from: 24.7, to: 24.78, at: at(3) },
    { field: "lineItems[0].sku", from: null, to: "W-1", at: at(4) },
    { field: "lineItems", from: [{ description: "x" }], to: [], at: at(4) },
  ];
  const d = doc({ review: { reviewedAt: at(6), corrections } });
  assert.deepEqual(await roundTrip(d), d);
  const r = (await svc<{ reviewed_at: Date }>("select reviewed_at from public.invoices i where document_id = $1", [d.id])).rows[0];
  assert.equal(r.reviewed_at.toISOString(), at(6));
});

test("NUL: Postgres rejects it in text and jsonb, so the mapper removes it and nothing else", async () => {
  await assert.rejects(svc("select $1::text", ["a\u0000b"]), /0x00|null character|invalid byte/i);
  await assert.rejects(svc("select $1::jsonb", [JSON.stringify({ a: "x\u0000" })]), /\\u0000|unsupported Unicode/i);

  const keep = "tab\tnewline\n\u0001bell\u0007 é ₹ 漢字 🧾 literal-\\u0000";
  const d = doc({
    fileName: "inv\u0000oice.pdf", error: "bad\u0000",
    issues: [{ field: "to\u0000tal", message: `${keep}\u0000`, severity: "error" }],
    invoice: invoice({ supplierName: `Ac\u0000me ${keep}`, notes: "\u0000", uncertainFields: ["no\u0000tes"], lineItems: [line({ description: "W\u0000idget" })] }),
    review: { reviewedAt: null, corrections: [{ field: "notes", from: "a\u0000", to: { ["k\u0000"]: "v" }, at: at(1) }] },
  });
  const rows = docToRows(d);
  assert.equal(rows.nulRemoved, true);
  assert.equal(docToRows(doc()).nulRemoved, false);
  const back = await roundTrip(d);
  assert.equal(back.fileName, "invoice.pdf");
  assert.equal(back.error, "bad");
  assert.equal(back.invoice!.supplierName, `Acme ${keep}`);
  assert.equal(back.invoice!.notes, "", "a value that was only NUL becomes empty, not null");
  assert.deepEqual(back.invoice!.uncertainFields, ["notes"]);
  assert.equal(back.invoice!.lineItems[0].description, "Widget");
  assert.deepEqual(back.issues, [{ field: "total", message: keep, severity: "error" }]);
  assert.deepEqual(back.review!.corrections, [{ field: "notes", from: "a", to: { k: "v" }, at: at(1) }]);
  assert.equal(JSON.stringify(back).includes("\u0000"), false);
});

test("LOCAL_OWNER, missing and non-UUID ids are rejected before reaching Postgres", () => {
  const upper = A.toUpperCase();
  for (const userId of [LOCAL_OWNER, "", "abc", upper, `{${A}}`, `${A} `, undefined, null, 42])
    assert.throws(() => docToRows(doc({ userId: userId as string })), /UUID user id/, String(userId));
  assert.throws(() => docToRows(doc({ id: "not-a-uuid-but-36-characters-long!!!" })), /UUID document id/);
  assert.throws(() => docToRows(doc({ size: 1.5 })), /integer/);
  assert.throws(() => docToRows(doc({ invoice: invoice({ total: Number.NaN }) })), /non-finite/);
});

test("ownership is preserved and cross-user rows are refused", async () => {
  const a = doc({ userId: A });
  const b = doc({ userId: B });
  assert.equal((await roundTrip(a)).userId, A);
  assert.equal((await roundTrip(b)).userId, B);
  assert.equal(docToRows(b).document.storage_path, `${B}/${b.id}.pdf`);
  assert.ok(docToRows(b).lineItems.every((li) => li.user_id === B) && docToRows(b).invoice!.user_id === B);

  // The database refuses an invoice for A's document owned by B (composite foreign key)...
  const stray = { ...docToRows(a).invoice!, user_id: B, document_id: a.id };
  await svc("delete from public.invoices where document_id = $1", [a.id]);
  await assert.rejects(insert("invoices", stray), /foreign key/);
  // ...and the mapper refuses mismatched rows handed to it.
  const docRow = (await svc<DocumentRow>("select * from public.documents where id = $1", [b.id])).rows[0];
  const invRow = (await svc<InvoiceRow>("select * from public.invoices where document_id = $1", [b.id])).rows[0];
  assert.throws(() => rowsToDoc({ ...docRow, user_id: A }, invRow), /another document/);
  assert.throws(() => rowsToDoc(docRow, invRow, [{ ...docToRows(b).lineItems[0], invoice_id: invRow.id, user_id: A }]), /another invoice/);
  assert.throws(() => rowsToDoc(docRow, null, docToRows(b).lineItems), /without an invoice/);
});

test("the database bumps version on update; the mapper never writes it", async () => {
  const d = doc();
  await save(d);
  await svc("update public.documents set status = 'needs_review' where id = $1", [d.id]);
  const row = (await svc<DocumentRow>("select * from public.documents where id = $1", [d.id])).rows[0];
  assert.equal(Number(row.version), 2);
  assert.equal("version" in rowsToDoc(row, null), false);
});

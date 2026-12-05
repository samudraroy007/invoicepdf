// Client folders and saved templates on both repositories (JSON file and the real migrations on PGlite), plus the
// export layouts that use them.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { before, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { ACCOUNTING_FORMATS, tallyXml, templateError, templateTable } from "../lib/export-formats.ts";
import { jsonRepo } from "../lib/repo/json.ts";
import { RepoError } from "../lib/repo/errors.ts";
import { createSupabaseRepo } from "../lib/repo/supabase.ts";
import type { Repo } from "../lib/repo/index.ts";
import { emptyInvoice, type Doc } from "../lib/schema.ts";
import { pgrest } from "./postgrest.ts";
import { migrate } from "./pglite.ts";

const pg = new PGlite();
const A = "00000000-0000-4000-8000-0000000000a1";
const B = "00000000-0000-4000-8000-0000000000b1";
before(async () => {
  await migrate(pg);
  await pg.query("insert into auth.users (id, email) values ($1, 'a1@example.com'), ($2, 'b1@example.com')", [A, B]);
});

const doc = (userId: string, p: Partial<Doc> = {}): Doc => {
  const at = new Date().toISOString();
  return { id: randomUUID(), userId, fileName: "a.pdf", size: 1, pages: 1, status: "ready", extractor: null, error: null, invoice: null, issues: [], createdAt: at, updatedAt: at, ...p };
};

for (const [name, repo] of [["json", jsonRepo], ["postgres", createSupabaseRepo(() => pgrest(pg))]] as [string, Repo][]) {
  test(`${name}: client folders are per owner, unique by name, and deleting one unfiles its documents`, async () => {
    const acme = await repo.addClient(A, "  Acme Traders ");
    assert.equal(acme.name, "Acme Traders");
    await assert.rejects(repo.addClient(A, "acme traders"), (e) => e instanceof RepoError && e.code === "conflict");
    await repo.addClient(B, "Acme Traders"); // another owner may use the same name
    assert.deepEqual((await repo.listClients(A)).map((c) => c.name), ["Acme Traders"]);

    const d = doc(A), other = doc(B);
    await repo.insertDocument(d);
    await repo.insertDocument(other);
    assert.deepEqual(await repo.setDocumentsClient(A, [d.id, other.id], acme.id), [d.id], "another owner's document is never touched");
    assert.equal((await repo.getDocument(A, d.id))!.clientId, acme.id);
    await assert.rejects(repo.setDocumentsClient(B, [other.id], acme.id), "another owner's client is refused");

    await repo.deleteClient(A, acme.id);
    assert.equal((await repo.getDocument(A, d.id))!.clientId ?? null, null);
    assert.ok(await repo.getDocument(A, d.id), "the document stays");
  });

  test(`${name}: templates save, replace, stay per owner and refuse duplicates`, async () => {
    const t = await repo.saveTemplate(A, { name: "Tally", columns: [{ field: "supplier", header: "Party" }] });
    const again = await repo.saveTemplate(A, { id: t.id, name: "Tally", columns: [{ field: "total", header: "Amount" }] });
    assert.deepEqual(again.columns, [{ field: "total", header: "Amount" }]);
    await assert.rejects(repo.saveTemplate(A, { name: "tally", columns: [{ field: "total", header: "x" }] }), (e) => e instanceof RepoError && e.code === "conflict");
    await assert.rejects(repo.saveTemplate(B, { id: t.id, name: "Mine", columns: [{ field: "total", header: "x" }] }), (e) => e instanceof RepoError && e.code === "not_found");
    assert.deepEqual(await repo.listTemplates(B), []);
    await repo.deleteTemplate(A, t.id);
    assert.deepEqual(await repo.listTemplates(A), []);
  });
}

const inv = (o: Partial<Doc["invoice"] & object> = {}) => ({ ...emptyInvoice(), supplierName: "A & B <Ltd>", invoiceNumber: "INV-1", invoiceDate: "2026-11-02", currency: "INR", total: 1180, taxAmount: 180, subtotal: 1000, ...o });

test("Tally XML: one balanced purchase voucher per invoice with a total; names are escaped", () => {
  const x = tallyXml([doc(A, { invoice: inv() }), doc(A, { invoice: inv({ total: null }) })]);
  assert.equal(x.match(/<VOUCHER /g)?.length, 1);
  assert.match(x, /<LEDGER NAME="A &#38; B &#60;Ltd&#62;"/);
  const amounts = [...x.matchAll(/<AMOUNT>(-?[\d.]+)<\/AMOUNT>/g)].map((m) => Number(m[1]));
  assert.deepEqual(amounts, [1180, -1000, -180]);
  assert.equal(amounts.reduce((a, b) => a + b, 0), 0, "credits equal debits");
  assert.match(x, /<DATE>20261102<\/DATE>/);
});

test("templates: chosen order and names; a line field gives one row per line item; bad input is refused", () => {
  const line = { description: "Pen", sku: null, quantity: 2, unit: null, unitPrice: 5, discount: null, taxRate: 18, taxAmount: 1.8, lineTotal: 10, sourcePage: 1, hsnCode: "9608" };
  const d = doc(A, { invoice: inv({ lineItems: [line, { ...line, description: "Ink" }] }), clientId: "c1" });
  assert.deepEqual(templateTable([d], [{ field: "total", header: "Amount" }, { field: "client", header: "Client" }], new Map([["c1", "Acme"]])),
    { header: ["Amount", "Client"], rows: [[1180, "Acme"]] });
  assert.deepEqual(templateTable([d], [{ field: "hsn", header: "HSN" }, { field: "description", header: "Item" }]).rows, [["9608", "Pen"], ["9608", "Ink"]]);
  assert.equal(templateError("x", [{ field: "total", header: "A" }]), null);
  assert.ok(templateError("x", [{ field: "password", header: "A" }]));
  assert.ok(templateError("", [{ field: "total", header: "A" }]));
  assert.ok(templateError("x", []));
});

test("accounting CSVs: one row per line, required Xero headers present", () => {
  const d = doc(A, { invoice: inv() });
  for (const f of ["zoho", "quickbooks", "xero"] as const) assert.equal(ACCOUNTING_FORMATS[f].build([d]).trim().split("\r\n").length, 2, f);
  assert.match(ACCOUNTING_FORMATS.xero.build([d]), /^﻿\*ContactName,\*InvoiceNumber/);
});

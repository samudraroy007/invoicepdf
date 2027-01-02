// Supplier accounts, outgoing webhooks, emailed invoices and direct sending, on the real migrations (PGlite) with the
// providers' replies faked at fetch.
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import fs from "node:fs";
import { before, beforeEach, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import * as accounting from "../lib/accounting.ts";
import { ACCOUNTING_FORMATS, tallyXml, templateTable } from "../lib/export-formats.ts";
import { getAddress, inboundAuthorized, receive, renewAddress } from "../lib/inbound.ts";
import { integrations } from "../lib/integrations-db.ts";
import { repo } from "../lib/repo/index.ts";
import { jsonRepo } from "../lib/repo/json.ts";
import { createSupabaseRepo } from "../lib/repo/supabase.ts";
import { emptyInvoice, type Doc, type Invoice } from "../lib/schema.ts";
import { dupKey } from "../lib/validate.ts";
import * as hooks from "../lib/webhooks.ts";
import * as emailRoute from "../app/api/webhooks/email/route.ts";
import * as callback from "../app/api/accounting/[provider]/callback/route.ts";
import { NextRequest } from "next/server";
import { givePlan, migrate } from "./pglite.ts";
import { pgrest } from "./postgrest.ts";

const pg = new PGlite();
const client = () => pgrest(pg);
const A = "00000000-0000-4000-8000-0000000000a1"; // Business plan
const B = "00000000-0000-4000-8000-0000000000b1"; // free
Object.assign(repo, createSupabaseRepo(client));
integrations.client = client;
Object.assign(process.env, { ACCOUNTING_TOKEN_KEY: "k".repeat(32), XERO_CLIENT_ID: "xid", XERO_CLIENT_SECRET: "xsec", QUICKBOOKS_CLIENT_ID: "qid", QUICKBOOKS_CLIENT_SECRET: "qsec", NEXT_PUBLIC_SITE_URL: "https://app.example", INBOUND_EMAIL_DOMAIN: "in.example", INBOUND_EMAIL_SECRET: "s".repeat(32) });

before(async () => {
  await migrate(pg);
  await pg.query("insert into auth.users (id, email) values ($1, 'a1@example.com'), ($2, 'b1@example.com')", [A, B]);
  await givePlan(pg, [A]);
});

const line = (description: string, lineTotal: number) => ({ description, sku: null, quantity: 1, unit: null, unitPrice: lineTotal, discount: null, taxRate: null, taxAmount: null, lineTotal, sourcePage: 1, hsnCode: null });
const invoice = (o: Partial<Invoice> = {}): Invoice => ({ ...emptyInvoice(), supplierName: "O'Neil Supplies", invoiceNumber: "INV-1", invoiceDate: "2026-12-01", currency: "USD", subtotal: 100, taxAmount: 10, total: 110, lineItems: [line("Paper", 60), line("Ink", 40)], ...o });
const doc = (userId: string, p: Partial<Doc> = {}): Doc => {
  const at = new Date().toISOString();
  return { id: randomUUID(), userId, fileName: "a.pdf", size: 1, pages: 1, status: "ready", extractor: "gemini", error: null, invoice: invoice(), issues: [], quality: null, review: { reviewedAt: at, corrections: [] }, createdAt: at, updatedAt: at, ...p };
};

// ---------- supplier accounts ----------

for (const [name, r] of [["json", jsonRepo], ["postgres", createSupabaseRepo(client)]] as const)
  test(`${name}: a supplier's account is remembered per owner, replaced and forgotten`, async () => {
    const key = dupKey("ACME, Ltd.");
    await r.setSupplierAccount(A, key, "429");
    await r.setSupplierAccount(A, dupKey("Other"), "300");
    await r.setSupplierAccount(A, key, "Office Expenses");
    assert.deepEqual(await r.listSupplierAccounts(A), new Map([["acmeltd", "Office Expenses"], ["other", "300"]]));
    assert.equal((await r.listSupplierAccounts(B)).size, 0);
    await r.setSupplierAccount(A, key, null);
    await r.setSupplierAccount(A, dupKey("Other"), null);
    assert.equal((await r.listSupplierAccounts(A)).size, 0);
  });

test("exports use the remembered account; suppliers without one keep the default", () => {
  const accounts = new Map([[dupKey("o'neil  SUPPLIES"), "Office Costs"]]);
  const docs = [doc(A), doc(A, { invoice: invoice({ supplierName: "Someone else" }) })];
  for (const [f, fallback] of [["zoho", "Cost of Goods Sold"], ["quickbooks", "Cost of Goods Sold"], ["xero", "300"]] as const) {
    const rows = ACCOUNTING_FORMATS[f].build(docs, accounts).trim().split("\r\n").slice(1);
    assert.deepEqual(rows.map((r) => r.includes("Office Costs")), [true, true, false, false], f);
    assert.ok(rows[2].includes(fallback), f);
  }
  const x = tallyXml(docs, accounts);
  assert.equal(x.match(/<LEDGERNAME>Office Costs</g)?.length, 1);
  assert.ok(!x.includes('LEDGER NAME="Office Costs"'), "the user's own ledger is never re-created");
  assert.deepEqual(templateTable(docs, [{ field: "account", header: "Ledger" }], undefined, accounts).rows, [["Office Costs"], [null]]);
});

// ---------- webhooks ----------

test("webhook addresses: https and public names only; private networks are blocked at connection time", () => {
  assert.equal(hooks.urlProblem("https://hooks.zapier.com/hooks/catch/1/abc"), null);
  for (const u of ["http://x.com", "https://127.0.0.1/a", "https://[::1]/", "https://localhost/", "https://x.com:8443/", "https://u:p@x.com/", "ftp://x.com", "", null, "https://2130706433/"]) assert.ok(hooks.urlProblem(u), String(u));
  for (const ip of ["::127.0.0.1", "::ffff:0:127.0.0.1", "64:ff9b:1::a9fe:a9fe", "2001::1", "127.0.0.1", "10.1.2.3", "169.254.169.254", "192.168.0.9", "172.20.0.1", "0.0.0.0", "::1", "::", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1"]) assert.ok(hooks.privateAddress(ip), ip);
  for (const ip of ["8.8.8.8", "172.32.0.1", "2606:4700::1111"]) assert.ok(!hooks.privateAddress(ip), ip);
});

test("webhooks: signed delivery of the owner's own invoice; free plans get none; a failure is retried and recorded", async () => {
  const sent: { url: string; headers: Record<string, string>; body: string }[] = [];
  let status = "200";
  hooks.transport.post = async (url, headers, body) => (sent.push({ url, headers, body }), status);
  const hook = await hooks.addWebhook(A, "https://hooks.example/a");
  assert.ok(hook !== "full");
  await hooks.addWebhook(B, "https://hooks.example/b");
  const mine = doc(A), theirs = doc(B);
  await repo.insertDocument(mine);
  await repo.insertDocument(theirs);

  await hooks.notify(A, "invoice.extracted", mine.id);
  await hooks.notify(A, "invoice.extracted", theirs.id); // not A's document
  await hooks.notify(B, "invoice.extracted", theirs.id); // free plan
  assert.deepEqual(sent.map((s) => s.url), ["https://hooks.example/a"]);
  const { body, headers } = sent[0];
  assert.equal(headers["X-InvoicePDF-Signature"], `sha256=${createHmac("sha256", hook.secret).update(body).digest("hex")}`);
  assert.equal(headers["X-InvoicePulls-Signature"], `sha256=${createHmac("sha256", hook.secret).update(body).digest("hex")}`);
  const e = JSON.parse(body);
  assert.equal(e.event, "invoice.extracted");
  assert.equal(e.document.invoice.invoiceNumber, "INV-1");
  assert.ok(!("userId" in e.document));

  status = "500";
  await hooks.notify(A, "invoice.reviewed", mine.id);
  assert.equal(sent.length, 3, "one retry");
  assert.equal(JSON.parse(sent[1].body).id, JSON.parse(sent[2].body).id);
  const list = await hooks.listWebhooks(A);
  assert.equal(list[0].last_status, "500");
  assert.ok(!("secret" in list[0]), "the secret is only in the creation reply");
  assert.equal(await hooks.testWebhook(B, hook.id), null, "another owner's webhook");
  await hooks.deleteWebhook(B, hook.id);
  assert.equal((await hooks.listWebhooks(A)).length, 1);
});

// ---------- email ----------

const SAMPLE = fs.readFileSync("samples/sample-invoice.pdf").toString("base64");
const docsOf = async (u: string) => (await repo.listDocuments(u)).filter((d) => d.fileName === "mailed.pdf");

test("email: only Postmark's secret gets in", async () => {
  const auth = (p: string) => `Basic ${Buffer.from(`postmark:${p}`).toString("base64")}`;
  assert.ok(inboundAuthorized(auth("s".repeat(32))));
  assert.ok(!inboundAuthorized(auth("x".repeat(32))));
  assert.ok(!inboundAuthorized(null));
  assert.ok(!inboundAuthorized(auth(""), ""), "no secret set: closed");
  assert.equal((await emailRoute.POST(new Request("https://app.example/api/webhooks/email", { method: "POST", body: "{}" }))).status, 403);
});

test("email: attachments become the address owner's documents once, however often Postmark repeats", async () => {
  await renewAddress(A);
  const { token } = (await getAddress(A))!;
  const mail = { MessageID: "m-1", OriginalRecipient: `${token.toUpperCase()}@in.example`, Attachments: [
    { Name: "mailed.pdf", Content: SAMPLE }, { Name: "logo.png", Content: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]).toString("base64") },
    { Name: "invite.ics", Content: "QUJD" }, { Name: "broken.pdf", Content: "QUJD" },
  ] };
  assert.equal(await receive(mail), "stored");
  assert.equal(await receive(mail), "stored");
  assert.equal((await docsOf(A)).length, 1);
  assert.equal((await getAddress(A))!.last_result, "1 file added. broken.pdf: Not a PDF file");

  await renewAddress(A);
  assert.equal(await receive({ ...mail, MessageID: "m-2" }), "ignored", "the old address stopped working");
  assert.equal(await receive({ ...mail, OriginalRecipient: "someone@in.example" }), "ignored");

  await renewAddress(B);
  assert.equal(await receive({ ...mail, OriginalRecipient: `${(await getAddress(B))!.token}@in.example` }), "stored");
  assert.equal((await docsOf(B)).length, 0, "free plan: nothing is stored");
  assert.match((await getAddress(B))!.last_result!, /needs the Pro or Business plan/);
});

// ---------- Xero and QuickBooks ----------

type Call = { method: string; url: URL; body: string; headers: Headers };
let calls: Call[] = [];
let reply: (c: Call) => unknown = () => ({});
const http = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status });
globalThis.fetch = (async (input: string, init: RequestInit = {}) => {
  const c = { method: init.method ?? "GET", url: new URL(input), body: String(init.body ?? ""), headers: new Headers(init.headers) };
  calls.push(c);
  const r = reply(c);
  if (r instanceof Error) throw r;
  return r instanceof Response ? r : http(200, r);
}) as typeof fetch;
beforeEach(() => { calls = []; });

const jwt = `h.${Buffer.from(JSON.stringify({ authentication_event_id: "ev1" })).toString("base64url")}.s`;
const token = (over = {}) => ({ access_token: jwt, refresh_token: "r1", expires_in: 1800, ...over });
const created = () => calls.filter((c) => c.method === "POST" && /\/(Invoices|bill)$/.test(c.url.pathname));

function xero(c: Call): unknown {
  if (c.url.pathname === "/connect/token") return token();
  if (c.url.pathname === "/connections") return [{ tenantId: "t1", tenantType: "ORGANISATION", tenantName: "Maple Florist" }];
  if (c.url.pathname.endsWith("/Contacts")) return { Contacts: c.method === "POST" ? [{ ContactID: "c1" }] : [] };
  return { Invoices: c.method === "POST" ? [{ InvoiceID: "bill-1" }] : [] };
}

test("tokens are stored encrypted and bound to their owner and provider", () => {
  const t = { access: "secret-access", refresh: "secret-refresh", expiresAt: 1 };
  const s = accounting.seal(t, A, "xero");
  assert.ok(!Buffer.from(s, "base64").toString("latin1").includes("secret"));
  assert.deepEqual(accounting.open(s, A, "xero"), t);
  assert.throws(() => accounting.open(s, B, "xero"));
  assert.throws(() => accounting.open(s, A, "quickbooks"));
});

test("bill lines always add up to the invoice: its own lines, or one line when they don't", () => {
  assert.deepEqual(accounting.billLines(invoice()), [{ description: "Paper", amount: 60 }, { description: "Ink", amount: 40 }]);
  assert.deepEqual(accounting.billLines(invoice({ total: 105 })), [{ description: "Invoice INV-1", amount: 95 }], "a discount the lines don't show");
  assert.deepEqual(accounting.billLines(invoice({ total: 0.3, taxAmount: null, lineItems: [line("a", 0.1), line("b", 0.2)] })).map((l) => l.amount), [0.1, 0.2]);
});

test("Xero: connect, then a reviewed invoice becomes one draft bill, never two", async () => {
  reply = xero;
  await accounting.connect(A, "xero", new URLSearchParams({ code: "abc" }));
  assert.equal(calls[1].url.searchParams.get("authEventId"), "ev1");
  assert.deepEqual((await accounting.listConnections(A)).map((c) => c.tenant_name), ["Maple Florist"]);
  await repo.setSupplierAccount(A, dupKey("O'Neil Supplies"), "429");
  const d = doc(A), unreviewed = doc(A, { status: "needs_review" }), theirs = doc(B);
  for (const x of [d, unreviewed, theirs]) await repo.insertDocument(x);

  calls = [];
  const r = await accounting.sendBills(A, "xero", [d.id, unreviewed.id, theirs.id]);
  assert.deepEqual(r.map((x) => x.status), ["sent", "error", "error"]);
  assert.match(r[1].message!, /reviewed first/);
  const [bill] = JSON.parse(created()[0].body).Invoices;
  assert.equal(created()[0].headers.get("xero-tenant-id"), "t1");
  assert.deepEqual([bill.Type, bill.Status, bill.Contact, bill.InvoiceNumber, bill.EnteredTotal, bill.LineAmountTypes], ["ACCPAY", "DRAFT", { ContactID: "c1" }, "INV-1", 110, "Exclusive"]);
  assert.deepEqual(bill.LineItems.map((l: { AccountCode: string; UnitAmount: number }) => [l.AccountCode, l.UnitAmount]), [["429", 60], ["429", 40]]);

  assert.equal((await accounting.sendBills(A, "xero", [d.id]))[0].status, "already");
  assert.equal(created().length, 1);
});

test("Xero: a lost reply is found again instead of entered twice; a refusal says why and can be retried", async () => {
  const d = doc(A, { invoice: invoice({ invoiceNumber: "INV-2" }) });
  await repo.insertDocument(d);
  let arrived = false;
  reply = (c) => {
    if (c.method === "POST" && c.url.pathname.endsWith("/Invoices")) return (arrived = true, new Error("socket closed"));
    if (c.url.pathname.endsWith("/Contacts")) return { Contacts: [{ ContactID: "c1" }] };
    if (c.url.pathname.endsWith("/Invoices") && arrived) return { Invoices: [{ InvoiceID: "bill-2" }] };
    return xero(c);
  };
  assert.match((await accounting.sendBills(A, "xero", [d.id]))[0].message!, /didn't respond/);
  assert.equal((await accounting.sendBills(A, "xero", [d.id]))[0].status, "already");
  assert.equal(created().length, 1);

  const e = doc(A, { invoice: invoice({ invoiceNumber: "INV-3" }) });
  await repo.insertDocument(e);
  reply = (c) => (c.method === "POST" && c.url.pathname.endsWith("/Invoices") ? http(400, { Elements: [{ ValidationErrors: [{ Message: "Account code '429' is not a valid code" }] }] }) : xero(c));
  assert.match((await accounting.sendBills(A, "xero", [e.id]))[0].message!, /Account code '429' is not a valid code/);
  reply = xero;
  assert.equal((await accounting.sendBills(A, "xero", [e.id]))[0].status, "sent");
});

test("expired access is refreshed and the new refresh token kept; a revoked one asks to reconnect", async () => {
  const d = doc(A, { invoice: invoice({ invoiceNumber: "INV-4" }) });
  await repo.insertDocument(d);
  const put = (expiresAt: number, refresh: string) => pg.query("update public.accounting_connections set tokens = $1 where user_id = $2 and provider = 'xero'", [accounting.seal({ access: "old", refresh, expiresAt }, A, "xero"), A]);
  await put(0, "r0");
  reply = (c) => (c.url.pathname === "/connect/token" ? token({ access_token: "new", refresh_token: "r9" }) : xero(c));
  assert.equal((await accounting.sendBills(A, "xero", [d.id]))[0].status, "sent");
  assert.equal(new URLSearchParams(calls[0].body).get("refresh_token"), "r0");
  assert.equal(calls[1].headers.get("authorization"), "Bearer new");
  const { rows } = await pg.query<{ tokens: string }>("select tokens from public.accounting_connections where provider = 'xero'");
  assert.equal(accounting.open(rows[0].tokens, A, "xero").refresh, "r9");
  await put(0, "dead");
  reply = () => http(400, { error: "invalid_grant" });
  await assert.rejects(accounting.sendBills(A, "xero", [d.id]), /connect again/);
});

test("QuickBooks: US companies only; the bill carries the tax and the supplier's account", async () => {
  let country = "GB";
  const qbo = (c: Call): unknown => {
    if (c.url.pathname.endsWith("/tokens/bearer")) return token({ access_token: "qa" });
    if (c.url.pathname.includes("/companyinfo/")) return { CompanyInfo: { CompanyName: "Sam's Shop", Country: country } };
    if (c.url.pathname.endsWith("/vendor")) return { Vendor: { Id: "7" } };
    if (c.url.pathname.endsWith("/bill")) return { Bill: { Id: "99" } };
    return { QueryResponse: /from Account where FullyQualifiedName/.test(c.url.searchParams.get("query")!) ? { Account: [{ Id: "64" }] } : {} };
  };
  reply = qbo;
  const back = new URLSearchParams({ code: "abc", realmId: "123" });
  await assert.rejects(accounting.connect(A, "quickbooks", back), /US QuickBooks companies only/);
  country = "US";
  await accounting.connect(A, "quickbooks", back);
  const d = doc(A, { invoice: invoice({ invoiceNumber: "INV-5" }) }), euro = doc(A, { invoice: invoice({ invoiceNumber: "INV-6", currency: "EUR" }) });
  await repo.insertDocument(d);
  await repo.insertDocument(euro);
  calls = [];
  const r = await accounting.sendBills(A, "quickbooks", [d.id, euro.id]);
  assert.equal(r[0].status, "sent");
  assert.match(r[1].message!, /US dollar/);
  assert.ok(calls.some((c) => c.url.searchParams.get("query")?.includes("DisplayName = 'O\\'Neil Supplies'")), "quotes are escaped");
  const bill = JSON.parse(created()[0].body);
  assert.equal(created()[0].url.pathname, "/v3/company/123/bill");
  assert.deepEqual(bill.VendorRef, { value: "7" });
  assert.equal(bill.Line.reduce((n: number, l: { Amount: number }) => n + l.Amount, 0), 110);
  assert.ok(bill.Line.every((l: { AccountBasedExpenseLineDetail: { AccountRef: { value: string } } }) => l.AccountBasedExpenseLineDetail.AccountRef.value === "64"));

  await accounting.disconnect(A, "quickbooks");
  assert.ok(calls.at(-1)!.url.pathname.endsWith("/tokens/revoke"));
  assert.deepEqual((await accounting.listConnections(A)).map((c) => c.provider), ["xero"]);
});

test("the OAuth return is refused unless this browser started it", async () => {
  const go = (cookie?: string) => callback.GET(new NextRequest("https://app.example/api/accounting/xero/callback?code=x&state=evil", { headers: cookie ? { cookie } : {} }), { params: Promise.resolve({ provider: "xero" }) });
  const { workspaceDb } = await import("../lib/owner.ts");
  const { USER_A } = await import("./supabase-server-stub.mjs") as { USER_A: string };
  await pg.query("insert into auth.users (id, email) values ($1, 'u@example.com')", [USER_A]);
  await givePlan(pg, [USER_A]);
  workspaceDb.client = client;
  process.env.DATA_STORE = "supabase"; // plans are looked up only on this store
  try {
    for (const c of [undefined, "accounting_state=other"]) {
      const res = await go(c);
      assert.equal(new URL(res.headers.get("location")!).pathname, "/app/settings");
      assert.match(decodeURIComponent(res.headers.get("set-cookie")!), /attempt expired/);
    }
    assert.equal(calls.length, 0, "no code was exchanged");
  } finally {
    delete process.env.DATA_STORE;
  }
});

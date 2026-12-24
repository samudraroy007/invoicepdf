// Sending reviewed invoices straight into Xero (as draft bills) or QuickBooks Online (as bills). OAuth 2.0 authorization
// code flow; tokens are stored encrypted. Endpoints and fields: developer.xero.com and developer.intuit.com, Dec 2026.
// shortcut: one Xero organisation and one QuickBooks company per workspace; key connections by client folder when bookkeepers ask for one per client.
import "server-only";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { isHttpsUrl } from "./env.ts";
import { accountOf, net } from "./export-formats.ts";
import { integrations, rows } from "./integrations-db.ts";
import { RepoError } from "./repo/errors.ts";
import { repo } from "./repo/index.ts";
import type { Doc, Invoice } from "./schema.ts";

export const PROVIDERS = ["xero", "quickbooks"] as const;
export type Provider = (typeof PROVIDERS)[number];
export const PROVIDER_NAME: Record<Provider, string> = { xero: "Xero", quickbooks: "QuickBooks" };
export const isProvider = (v: unknown): v is Provider => PROVIDERS.includes(v as Provider);
/** Each send makes up to five provider calls, and the request has 60 seconds on Netlify. The browser sends in batches. */
export const MAX_SEND = 5;

const OAUTH = {
  xero: { authorize: "https://login.xero.com/identity/connect/authorize", token: "https://identity.xero.com/connect/token", revoke: "https://identity.xero.com/connect/revocation", scope: "offline_access accounting.invoices accounting.contacts" },
  quickbooks: { authorize: "https://appcenter.intuit.com/connect/oauth2", token: "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer", revoke: "https://developer.api.intuit.com/v2/oauth2/tokens/revoke", scope: "com.intuit.quickbooks.accounting" },
} as const;
const XERO_API = "https://api.xero.com/api.xro/2.0";
const qboApi = () => (process.env.QUICKBOOKS_SANDBOX === "true" ? "https://sandbox-quickbooks.api.intuit.com" : "https://quickbooks.api.intuit.com");

const secretKey = () => process.env.ACCOUNTING_TOKEN_KEY?.trim() ?? "";
function app(p: Provider) {
  const [id, secret] = (p === "xero" ? [process.env.XERO_CLIENT_ID, process.env.XERO_CLIENT_SECRET] : [process.env.QUICKBOOKS_CLIENT_ID, process.env.QUICKBOOKS_CLIENT_SECRET]).map((v) => v?.trim());
  return id && secret ? { id, secret } : null;
}
/** The providers this server is set up for. */
export const availableProviders = (): Provider[] => (integrations.client && secretKey().length >= 32 && isHttpsUrl(process.env.NEXT_PUBLIC_SITE_URL) ? PROVIDERS.filter(app) : []);
const redirectUri = (p: Provider) => `${new URL(process.env.NEXT_PUBLIC_SITE_URL!).origin}/api/accounting/${p}/callback`;

/** A problem to show the customer as it is. */
export class AccountingError extends Error {}

// ---------- tokens ----------

type Tokens = { access: string; refresh: string; expiresAt: number };
export type Connection = { provider: Provider; tenant_id: string; tenant_name: string };
type Row = Connection & { user_id: string; tokens: string };

const key = () => createHash("sha256").update(secretKey()).digest();
/** The owner and provider are bound in: one customer's stored tokens can't be read as another's. */
export function seal(t: Tokens, userId: string, p: Provider): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key(), iv).setAAD(Buffer.from(`${userId}:${p}`));
  const data = Buffer.concat([c.update(JSON.stringify(t), "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), data]).toString("base64");
}
export function open(sealed: string, userId: string, p: Provider): Tokens {
  const b = Buffer.from(sealed, "base64");
  const d = createDecipheriv("aes-256-gcm", key(), b.subarray(0, 12)).setAAD(Buffer.from(`${userId}:${p}`)).setAuthTag(b.subarray(12, 28));
  return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8"));
}

const basic = (p: Provider) => `Basic ${Buffer.from(`${app(p)!.id}:${app(p)!.secret}`).toString("base64")}`;
const reconnect = (p: Provider) => new AccountingError(`${PROVIDER_NAME[p]} needs you to connect again. Open Settings and reconnect it.`);

async function call(p: Provider, url: string, init: RequestInit = {}): Promise<{ status: number; body: unknown }> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(10_000) });
  } catch {
    throw new AccountingError(`${PROVIDER_NAME[p]} didn't respond. Try again in a few minutes.`);
  }
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function tokenRequest(p: Provider, params: Record<string, string>): Promise<Tokens> {
  const { status, body } = await call(p, OAUTH[p].token, { method: "POST", headers: { Authorization: basic(p), Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(params).toString() });
  const t = body as { access_token?: string; refresh_token?: string; expires_in?: number } | null;
  if (status !== 200 || !t?.access_token || !t.refresh_token) {
    console.error(`[accounting] ${p} token request failed: ${status}`);
    throw status >= 500 || status === 429 ? new AccountingError(`${PROVIDER_NAME[p]} is unavailable. Try again in a few minutes.`) : reconnect(p);
  }
  return { access: t.access_token, refresh: t.refresh_token, expiresAt: Date.now() + (t.expires_in ?? 1800) * 1000 };
}

// ---------- connecting ----------

export function authorizeUrl(p: Provider, state: string): string {
  return `${OAUTH[p].authorize}?${new URLSearchParams({ response_type: "code", client_id: app(p)!.id, redirect_uri: redirectUri(p), scope: OAUTH[p].scope, state })}`;
}

const table = () => integrations.client!().from("accounting_connections");

export const listConnections = (userId: string) => rows<Connection>("list_accounting", table().select("provider,tenant_id,tenant_name").eq("user_id", userId));

/** Finishes the OAuth return: swaps the code for tokens, finds which books were connected and stores both. */
export async function connect(userId: string, p: Provider, params: URLSearchParams): Promise<void> {
  const tokens = await tokenRequest(p, { grant_type: "authorization_code", code: params.get("code") ?? "", redirect_uri: redirectUri(p) });
  const auth = { Authorization: `Bearer ${tokens.access}`, Accept: "application/json" };
  let tenant: { id: string; name: string };
  if (p === "xero") {
    // Earlier connections of this Xero user are listed too; authEventId keeps only what was just picked.
    const claims = JSON.parse(Buffer.from(tokens.access.split(".")[1] ?? "", "base64url").toString("utf8") || "{}") as { authentication_event_id?: string };
    const { body } = await call(p, `https://api.xero.com/connections${claims.authentication_event_id ? `?authEventId=${encodeURIComponent(claims.authentication_event_id)}` : ""}`, { headers: auth });
    const orgs = (Array.isArray(body) ? body as { tenantId: string; tenantType: string; tenantName: string | null }[] : []).filter((t) => t.tenantType === "ORGANISATION");
    if (orgs.length !== 1) throw new AccountingError(orgs.length ? "Pick one Xero organisation only, then connect again." : "No Xero organisation was connected. Try again and pick one.");
    tenant = { id: orgs[0].tenantId, name: orgs[0].tenantName ?? "Xero organisation" };
  } else {
    const realm = params.get("realmId") ?? "";
    if (!/^\d{1,30}$/.test(realm)) throw new AccountingError("QuickBooks didn't say which company to use. Try again.");
    const { status, body } = await call(p, `${qboApi()}/v3/company/${realm}/companyinfo/${realm}?minorversion=75`, { headers: auth });
    const info = (body as { CompanyInfo?: { CompanyName?: string; Country?: string } } | null)?.CompanyInfo;
    if (status !== 200 || !info) throw new AccountingError("QuickBooks didn't share the company's details. Try again.");
    // shortcut: US companies only; elsewhere every line needs the company's own VAT/GST code, and a wrong one is a wrong tax return. Add a tax-code picker for others.
    if (info.Country !== "US") throw new AccountingError("Direct sending works with US QuickBooks companies only for now. Use the QuickBooks file export instead.");
    tenant = { id: realm, name: info.CompanyName ?? "QuickBooks company" };
  }
  const values = { tenant_id: tenant.id, tenant_name: tenant.name, tokens: seal(tokens, userId, p), updated_at: new Date().toISOString() };
  const changed = await rows("update_accounting", table().update(values).eq("user_id", userId).eq("provider", p).select("provider"));
  if (!changed.length) await rows("add_accounting", table().insert({ user_id: userId, provider: p, ...values }));
}

async function load(userId: string, p: Provider): Promise<Row | null> {
  return (await rows<Row>("load_accounting", table().select("user_id,provider,tenant_id,tenant_name,tokens").eq("user_id", userId).eq("provider", p).limit(1)))[0] ?? null;
}

/** Forgets the connection here even when the provider can't be told (the customer can also remove the app there). */
export async function disconnect(userId: string, p: Provider): Promise<void> {
  const row = await load(userId, p);
  if (!row) return;
  try {
    const token = open(row.tokens, userId, p).refresh;
    const json = p === "quickbooks";
    await call(p, OAUTH[p].revoke, { method: "POST", headers: { Authorization: basic(p), Accept: "application/json", "Content-Type": json ? "application/json" : "application/x-www-form-urlencoded" }, body: json ? JSON.stringify({ token }) : new URLSearchParams({ token }).toString() });
  } catch {
    console.error(`[accounting] ${p} revoke failed`);
  }
  await rows("delete_accounting", table().delete().eq("user_id", userId).eq("provider", p));
}

// ---------- bills ----------

const cents = (n: number) => Math.round(n * 100);

/**
 * The bill's lines before tax, always adding up to total − tax. When the invoice's own lines don't (a discount, freight,
 * tax-inclusive prices), one line carries the whole amount: a bill must never total something else than the invoice.
 */
export function billLines(inv: Invoice): { description: string; amount: number }[] {
  const due = cents(inv.total!) - cents(inv.taxAmount ?? 0);
  const lines = inv.lineItems.map((l) => ({ description: (l.description?.trim() || "Item").slice(0, 4000), amount: net(l, inv) }));
  if (lines.length && lines.every((l) => l.amount !== null) && lines.reduce((n, l) => n + cents(l.amount!), 0) === due) return lines.map((l) => ({ ...l, amount: cents(l.amount!) / 100 }));
  return [{ description: `Invoice ${inv.invoiceNumber}`, amount: due / 100 }];
}

/** Why an invoice can't be sent yet, or null. */
export function sendProblem(doc: Doc): string | null {
  const i = doc.invoice;
  if (!i || doc.status !== "ready") return "Mark it reviewed first.";
  if (!i.supplierName?.trim() || !i.invoiceNumber?.trim() || !/^\d{4}-\d{2}-\d{2}$/.test(i.invoiceDate ?? "")) return "It needs a supplier, an invoice number and an invoice date first.";
  if (i.total === null || i.total <= 0) return "Only invoices with a total above zero can be sent.";
  return null;
}

type Api = (path: string, body?: unknown) => Promise<Record<string, unknown>>;

/** Calls the provider's API as this connection; a refusal carries the provider's own reason, which names what to fix. */
function api(p: Provider, tenant: string, access: string): Api {
  return async (path, body) => {
    const { status, body: reply } = await call(p, p === "xero" ? XERO_API + path : `${qboApi()}/v3/company/${tenant}${path}${path.includes("?") ? "&" : "?"}minorversion=75`, {
      method: body ? "POST" : "GET",
      headers: { Authorization: `Bearer ${access}`, Accept: "application/json", ...(p === "xero" && { "xero-tenant-id": tenant }), ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (status >= 200 && status < 300 && reply) return reply as Record<string, unknown>;
    if (status === 401 || status === 403) throw reconnect(p);
    if (status === 429) throw new AccountingError(`${PROVIDER_NAME[p]} is limiting requests. Wait a minute, then send the rest.`);
    const r = reply as { Elements?: { ValidationErrors?: { Message?: string }[] }[]; Fault?: { Error?: { Detail?: string; Message?: string }[] } } | null;
    const why = r?.Elements?.[0]?.ValidationErrors?.[0]?.Message ?? r?.Fault?.Error?.[0]?.Detail ?? r?.Fault?.Error?.[0]?.Message;
    console.error(`[accounting] ${p} refused a request: ${status}`); // the reason can quote the invoice: never logged
    throw status >= 500 ? new AccountingError(`${PROVIDER_NAME[p]} is unavailable. Try again in a few minutes.`) : new AccountingError(`${PROVIDER_NAME[p]} refused it${why ? `: ${String(why).slice(0, 300)}` : "."}`);
  };
}

const first = <T>(v: unknown) => (Array.isArray(v) ? (v[0] as T | undefined) : undefined);

/** Creates the bill unless one with this supplier and number is already there; its id either way. */
async function xeroBill(call: Api, inv: Invoice, account: string | null): Promise<{ id: string; existed: boolean }> {
  const quoted = (s: string) => `"${s.replace(/["\\]/g, "\\$&")}"`;
  const where = (q: string) => `?where=${encodeURIComponent(q)}`;
  const name = inv.supplierName!.trim().slice(0, 255);
  type Contact = { ContactID: string };
  const found = first<Contact>((await call(`/Contacts${where(`Name==${quoted(name)}`)}`)).Contacts);
  if (found) {
    const bill = first<{ InvoiceID: string }>((await call(`/Invoices${where(`Type=="ACCPAY" AND InvoiceNumber==${quoted(inv.invoiceNumber!.trim())} AND Contact.ContactID==guid("${found.ContactID}") AND Status!="VOIDED" AND Status!="DELETED"`)}`)).Invoices);
    if (bill) return { id: bill.InvoiceID, existed: true };
  }
  const contact = found ?? first<Contact>((await call("/Contacts", { Contacts: [{ Name: name }] })).Contacts)!;
  const made = first<{ InvoiceID: string }>((await call("/Invoices", { Invoices: [{
    Type: "ACCPAY", Status: "DRAFT", Contact: { ContactID: contact.ContactID }, InvoiceNumber: inv.invoiceNumber!.trim(), Date: inv.invoiceDate,
    DueDate: inv.dueDate ?? inv.invoiceDate, ...(inv.currency && { CurrencyCode: inv.currency }),
    // Xero works the tax out from the account's own rate; EnteredTotal shows the draft's reader if that differs from the invoice.
    LineAmountTypes: inv.taxAmount ? "Exclusive" : "NoTax", EnteredTotal: inv.total,
    LineItems: billLines(inv).map((l) => ({ Description: l.description, Quantity: 1, UnitAmount: l.amount, ...(account && { AccountCode: account }) })),
  }] })).Invoices);
  if (!made?.InvoiceID) throw new Error("no bill id");
  return { id: made.InvoiceID, existed: false };
}

async function quickBooksBill(call: Api, inv: Invoice, account: string | null): Promise<{ id: string; existed: boolean }> {
  if (inv.currency && inv.currency !== "USD") throw new AccountingError("Only US dollar invoices can be sent to QuickBooks.");
  if (!account) throw new AccountingError("Set this supplier's account on the invoice page first: QuickBooks needs one.");
  type Entity = { Id: string };
  const find = async (entity: string, where: string) =>
    first<Entity>(((await call(`/query?query=${encodeURIComponent(`select * from ${entity} where ${where} maxresults 1`)}`)).QueryResponse as Record<string, unknown> | undefined)?.[entity]);
  const quoted = (s: string) => `'${s.replace(/['\\]/g, "\\$&")}'`;
  const name = inv.supplierName!.replace(/[:\t\r\n]+/g, " ").trim().slice(0, 100); // a colon isn't allowed in QuickBooks names
  const number = inv.invoiceNumber!.trim();
  if (number.length > 21) throw new AccountingError("QuickBooks allows invoice numbers of up to 21 characters.");

  const ledger = (await find("Account", `FullyQualifiedName = ${quoted(account)}`)) ?? (await find("Account", `AcctNum = ${quoted(account)}`));
  if (!ledger) throw new AccountingError(`QuickBooks has no account called "${account}". Check the supplier's account on the invoice page.`);
  const known = await find("Vendor", `DisplayName = ${quoted(name)}`);
  if (known) {
    const bill = await find("Bill", `DocNumber = ${quoted(number)} and VendorRef = ${quoted(known.Id)}`);
    if (bill) return { id: bill.Id, existed: true };
  }
  const vendor = known ?? ((await call("/vendor", { DisplayName: name })).Vendor as Entity);
  // US sales tax on a purchase is part of its cost, so it goes to the same account.
  const lines = [...billLines(inv), ...(inv.taxAmount ? [{ description: "Sales tax", amount: inv.taxAmount }] : [])];
  const made = (await call("/bill", {
    VendorRef: { value: vendor.Id }, DocNumber: number, TxnDate: inv.invoiceDate, DueDate: inv.dueDate ?? inv.invoiceDate, CurrencyRef: { value: "USD" },
    Line: lines.map((l) => ({ DetailType: "AccountBasedExpenseLineDetail", Amount: l.amount, Description: l.description, AccountBasedExpenseLineDetail: { AccountRef: { value: ledger.Id } } })),
  })).Bill as Entity | undefined;
  if (!made?.Id) throw new Error("no bill id");
  return { id: made.Id, existed: false };
}

export type SendResult = { id: string; status: "sent" | "already" | "error"; message?: string };
type Sent = { remote_id: string | null; created_at: string };
const RUNNING_MS = 2 * 60_000; // longer than one request can run

/** Sends up to MAX_SEND of the owner's documents, one at a time. One refusal doesn't stop the rest. */
export async function sendBills(userId: string, p: Provider, ids: string[]): Promise<SendResult[]> {
  const row = await load(userId, p);
  if (!row) throw new AccountingError(`Connect ${PROVIDER_NAME[p]} in Settings first.`);
  let tokens: Tokens;
  try { tokens = open(row.tokens, userId, p); } catch { throw reconnect(p); } // the server's key was changed
  if (tokens.expiresAt - Date.now() < 2 * 60_000) {
    // shortcut: no lock around the refresh; two sends in the same second can refresh twice, and the loser asks to reconnect. Lock the row if seen.
    tokens = await tokenRequest(p, { grant_type: "refresh_token", refresh_token: tokens.refresh });
    await rows("refresh_accounting", table().update({ tokens: seal(tokens, userId, p), updated_at: new Date().toISOString() }).eq("user_id", userId).eq("provider", p));
  }
  const accounts = await repo.listSupplierAccounts(userId);
  const provider = api(p, row.tenant_id, tokens.access);
  const sends = () => integrations.client!().from("accounting_sends");

  const send = async (id: string): Promise<SendResult> => {
    const error = (message: string): SendResult => ({ id, status: "error", message });
    const doc = await repo.getDocument(userId, id);
    if (!doc) return error("It was deleted.");
    const problem = sendProblem(doc);
    if (problem) return error(problem);
    const mine = { document_id: id, provider: p, tenant_id: row.tenant_id };
    // The row is the claim: its primary key lets only one send of this invoice run.
    const claim = () => rows("claim_send", sends().insert({ user_id: userId, ...mine }));
    const clear = () => rows("clear_send", sends().delete().eq("document_id", id).eq("provider", p).eq("tenant_id", row.tenant_id).eq("user_id", userId));
    try {
      await claim();
    } catch (e) {
      if (!(e instanceof RepoError && e.code === "conflict")) throw e;
      const [sent] = await rows<Sent>("find_send", sends().select("remote_id,created_at").eq("document_id", id).eq("provider", p).eq("tenant_id", row.tenant_id).limit(1));
      if (sent?.remote_id) return { id, status: "already" };
      if (sent && Date.now() - Date.parse(sent.created_at) < RUNNING_MS) return error("It is being sent right now.");
      await clear(); // a send that never finished: the lookup by supplier and number finds its bill if it got through
      await claim();
    }
    try {
      const bill = await (p === "xero" ? xeroBill : quickBooksBill)(provider, doc.invoice!, accountOf(accounts, doc.invoice!));
      await rows("record_send", sends().update({ remote_id: bill.id }).eq("document_id", id).eq("provider", p).eq("tenant_id", row.tenant_id).eq("user_id", userId));
      return { id, status: bill.existed ? "already" : "sent" };
    } catch (e) {
      await clear().catch(() => undefined);
      if (e instanceof AccountingError) return error(e.message);
      console.error(`[accounting] ${p} send of ${id} failed: ${e instanceof RepoError ? e.code : (e as Error).name}`);
      return error("It couldn't be sent. Try again.");
    }
  };
  const results: SendResult[] = [];
  for (const id of ids) results.push(await send(id));
  return results;
}

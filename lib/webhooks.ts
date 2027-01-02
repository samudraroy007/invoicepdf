// Outgoing webhooks (Zapier, Make, own software): a signed POST when an invoice is extracted or marked reviewed.
// No Next.js import: the extraction worker calls notify().
// shortcut: two tries, then the event is dropped (GET /api/documents still has the invoice); add a delivery queue if customers miss events.
import "server-only";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import dns from "node:dns";
import https from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { integrations, ownerPerks, rows } from "./integrations-db.ts";
import { repo } from "./repo/index.ts";
import { toRepoError, logRepoError } from "./repo/errors.ts";
import type { Doc } from "./schema.ts";

export type WebhookEvent = "invoice.extracted" | "invoice.reviewed" | "test";
export type Webhook = { id: string; url: string; last_status: string | null; last_at: string | null };
export const MAX_WEBHOOKS = 5;
const TIMEOUT_MS = 8_000;

// The URL is the customer's, so it must never reach this server's own network (cloud metadata, localhost, LAN).
const blocked = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4]] as const) blocked.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [["::", 128], ["::1", 128], ["64:ff9b::", 96], ["2002::", 16], ["::", 96], ["::ffff:0:0:0", 96], ["64:ff9b:1::", 48], ["2001::", 32], ["fec0::", 10], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]] as const) blocked.addSubnet(net, bits, "ipv6");
export const privateAddress = (ip: string) => blocked.check(ip, isIP(ip) === 6 ? "ipv6" : "ipv4");

/** The address is checked where the connection is made, so a name that later points inside can't slip through. */
const publicLookup: LookupFunction = (host, options, cb) =>
  dns.lookup(host, options, (err, address, family) => {
    const list = Array.isArray(address) ? address.map((a) => a.address) : [address];
    if (!err && list.some(privateAddress)) return cb(Object.assign(new Error("private address"), { code: "EPRIVATE" }), "", 0);
    (cb as (e: Error | null, a: unknown, f?: number) => void)(err, address, family);
  });

/** Why a URL can't be a webhook, or null. */
export function urlProblem(raw: unknown): string | null {
  const u = typeof raw === "string" && raw.length <= 2000 && URL.canParse(raw) ? new URL(raw) : null;
  if (!u || u.protocol !== "https:") return "Enter a full https:// address.";
  if (u.port || u.username || u.password || isIP(u.hostname.replace(/^\[|\]$/g, "")) || !u.hostname.includes(".")) return "Use a public web address, without a port, a login or a bare IP number.";
  return null;
}

/** One POST, never following redirects; the response's status, or what went wrong. Swappable for tests. */
export const transport = {
  post: (url: string, headers: Record<string, string>, body: string) => new Promise<string>((resolve) => {
    const req = https.request(url, { method: "POST", headers: { ...headers, "Content-Length": Buffer.byteLength(body) }, lookup: publicLookup, signal: AbortSignal.timeout(TIMEOUT_MS) }, (res) => {
      res.destroy(); // only the status matters
      resolve(String(res.statusCode));
    });
    req.on("error", (e: NodeJS.ErrnoException) => resolve(e.code === "EPRIVATE" ? "address not allowed" : "no reply"));
    req.end(body);
  }),
};
const ok = (status: string) => /^2\d\d$/.test(status);

type Row = Webhook & { secret: string };
const table = () => integrations.client!().from("webhooks");

export const listWebhooks = (userId: string) => rows<Webhook>("list_webhooks", table().select("id,url,last_status,last_at").eq("user_id", userId).order("created_at"));

/** The new webhook with its signing secret (shown once), or "full". */
export async function addWebhook(userId: string, url: string): Promise<Row | "full"> {
  if ((await listWebhooks(userId)).length >= MAX_WEBHOOKS) return "full";
  return (await rows<Row>("add_webhook", table().insert({ user_id: userId, url, secret: `whsec_${randomBytes(32).toString("base64url")}` }).select("id,url,secret,last_status,last_at")))[0];
}

export const deleteWebhook = (userId: string, id: string) => rows("delete_webhook", table().delete().eq("user_id", userId).eq("id", id));

async function deliver(hook: Row, event: WebhookEvent, doc: Doc | null): Promise<string> {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { userId, ...document } = doc ?? ({} as Doc);
  const body = JSON.stringify({ id: randomUUID(), event, createdAt: new Date().toISOString(), document: doc ? document : null });
  const signature = `sha256=${createHmac("sha256", hook.secret).update(body).digest("hex")}`;
  // The old header stays for receivers set up before the rename.
  const headers = { "Content-Type": "application/json", "X-InvoicePulls-Signature": signature, "X-InvoicePDF-Signature": signature };
  let status = await transport.post(hook.url, headers, body);
  if (!ok(status) && event !== "test") {
    await new Promise((r) => setTimeout(r, 2000));
    status = await transport.post(hook.url, headers, body); // same id: the receiver can drop a repeat
  }
  await rows("webhook_result", table().update({ last_status: status, last_at: new Date().toISOString() }).eq("id", hook.id));
  return status;
}

const hooksOf = (userId: string) => rows<Row>("webhooks", table().select("id,url,secret,last_status,last_at").eq("user_id", userId));

/** Tells the owner's webhooks about one invoice. Never throws: the invoice is saved whatever happens here. */
export async function notify(userId: string, event: WebhookEvent, documentId: string): Promise<void> {
  if (!integrations.client) return;
  try {
    const hooks = await hooksOf(userId);
    if (!hooks.length || !(await ownerPerks(userId)).api) return;
    const doc = await repo.getDocument(userId, documentId);
    if (doc?.invoice) await Promise.all(hooks.map((h) => deliver(h, event, doc)));
  } catch (e) {
    logRepoError(toRepoError("notify_webhooks", e));
  }
}

/** Sends the newest extracted invoice (or none) as a "test" event; the result, or null for an unknown id. */
export async function testWebhook(userId: string, id: string): Promise<{ ok: boolean; status: string } | null> {
  const hook = (await hooksOf(userId)).find((h) => h.id === id);
  if (!hook) return null;
  const status = await deliver(hook, "test", (await repo.listDocuments(userId)).find((d) => d.invoice) ?? null);
  return { ok: ok(status), status };
}

// Invoices by email. Postmark receives mail for INBOUND_EMAIL_DOMAIN and posts it to /api/webhooks/email; the address's
// random token says whose workspace it is. Attachments then take the same path as an upload.
import "server-only";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { MAX_FILES } from "./extract.ts";
import { ingest, type Incoming } from "./ingest.ts";
import { integrations, ownerPerks, rows } from "./integrations-db.ts";
import { startExtraction } from "./jobs.ts";
import { isPhoto } from "./photo.ts";
import { repo } from "./repo/index.ts";

/** Small images in an email are signature logos and icons, not photos of bills. */
const LOGO_BYTES = 40_000;

export const inboundDomain = () => (process.env.INBOUND_EMAIL_DOMAIN?.trim() && (process.env.INBOUND_EMAIL_SECRET?.trim().length ?? 0) >= 32 ? process.env.INBOUND_EMAIL_DOMAIN.trim().toLowerCase() : null);

const sha = (s: string) => createHash("sha256").update(s).digest();
/** Postmark doesn't sign: the secret is the password in the webhook URL it calls (https://postmark:<secret>@…). */
export function inboundAuthorized(header: string | null, secret = process.env.INBOUND_EMAIL_SECRET?.trim()): boolean {
  if (!secret || secret.length < 32 || !header?.startsWith("Basic ")) return false;
  const password = Buffer.from(header.slice(6), "base64").toString("utf8").split(":").slice(1).join(":");
  return timingSafeEqual(sha(password), sha(secret));
}

type Address = { user_id: string; token: string; last_at: string | null; last_result: string | null };
const table = () => integrations.client!().from("inbound_addresses");

export async function getAddress(userId: string): Promise<Address | null> {
  return (await rows<Address>("inbound_address", table().select("user_id,token,last_at,last_result").eq("user_id", userId).limit(1)))[0] ?? null;
}

/** Creates the workspace's address, or replaces it: mail to the old one is then ignored. */
export async function renewAddress(userId: string): Promise<void> {
  const token = randomBytes(10).toString("hex");
  const changed = await rows("renew_inbound_address", table().update({ token }).eq("user_id", userId).select("user_id"));
  if (!changed.length) await rows("add_inbound_address", table().insert({ user_id: userId, token }));
}

type Mail = { MessageID?: unknown; OriginalRecipient?: unknown; Attachments?: unknown };

/** Same message and attachment, same document id: Postmark repeats a delivery it got no 200 for. */
function documentId(owner: string, messageId: string, n: number) {
  const h = sha(`${owner}:${messageId}:${n}`).toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** "retry" when storage was briefly down, so Postmark must send the message again. */
export async function receive(mail: Mail): Promise<"stored" | "ignored" | "retry"> {
  const token = typeof mail.OriginalRecipient === "string" ? mail.OriginalRecipient.toLowerCase().split("@")[0] : "";
  if (!/^[0-9a-f]{20}$/.test(token) || typeof mail.MessageID !== "string") return "ignored";
  const [address] = await rows<Address>("inbound_token", table().select("user_id,token,last_at,last_result").eq("token", token).limit(1));
  if (!address) return "ignored";
  const owner = address.user_id;
  const perks = await ownerPerks(owner);

  const files: Incoming[] = [];
  let already = 0;
  const attachments = Array.isArray(mail.Attachments) ? (mail.Attachments as { Name?: unknown; Content?: unknown }[]) : [];
  if (perks.integrations) for (const [n, a] of attachments.entries()) {
    if (typeof a?.Content !== "string") continue;
    const name = typeof a.Name === "string" ? a.Name : "attachment";
    const buf = Buffer.from(a.Content, "base64");
    if (isPhoto(buf) ? buf.length < LOGO_BYTES : !/\.pdf$/i.test(name) && !buf.subarray(0, 5).equals(Buffer.from("%PDF-"))) continue; // logos, calendar files, …
    const id = documentId(owner, mail.MessageID, n);
    if (await repo.getDocument(owner, id)) already++;
    else if (files.length < MAX_FILES) files.push({ name, buf, id });
  }
  const { results, accepted } = await ingest(owner, perks.retentionDays, files);
  await startExtraction(owner, accepted);

  // Shown in Settings: the sender gets no reply, so this is where a refused file is explained.
  const added = results.filter((r) => r.id).length + already;
  const refused = results.filter((r) => r.error).map((r) => `${r.fileName}: ${r.error}`);
  const last_result = [!perks.integrations ? "Ignored: emailing invoices needs the Pro or Business plan" : added ? `${added} file${added === 1 ? "" : "s"} added` : refused.length ? "" : "No PDF, JPG or PNG attached", ...refused].filter(Boolean).join(". ").slice(0, 500);
  await rows("inbound_result", table().update({ last_at: new Date().toISOString(), last_result }).eq("user_id", owner));
  return results.some((r) => r.retry) ? "retry" : "stored";
}

// Error alerts to a Discord or Slack webhook (ALERT_WEBHOOK_URL; unset = off). Only a fixed place name and an error
// name or code are sent: never a message, id, user or invoice data.
const QUIET_MS = 10 * 60_000;
const sent = new Map<string, number>();

export async function alert(where: string, e?: unknown): Promise<void> {
  const url = process.env.ALERT_WEBHOOK_URL;
  if (!url) return;
  const x = e as { code?: unknown; status?: unknown; name?: unknown } | null | undefined;
  const why = String(x?.code ?? x?.status ?? x?.name ?? "");
  const text = `InvoicePulls error: ${where}${why ? ` (${why})` : ""}`;
  // shortcut: quiet period per server instance, so a fresh instance can repeat an alert; store it if that gets noisy.
  if (Date.now() - (sent.get(text) ?? -QUIET_MS) < QUIET_MS) return;
  sent.set(text, Date.now());
  try {
    // Discord reads "content", Slack reads "text".
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content: text, text }), signal: AbortSignal.timeout(3000) });
    if (!res.ok) console.error(`[alert] not delivered: ${res.status}`);
  } catch {
    console.error("[alert] not delivered"); // an alert must never break the request it reports
  }
}

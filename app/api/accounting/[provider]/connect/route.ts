import { randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import { authorizeUrl, availableProviders, isProvider } from "@/lib/accounting";
import { unauthorized, upgradeRequired, workspace } from "@/lib/owner";

/** Starts connecting Xero or QuickBooks: the browser goes to the provider and comes back to ../callback. */
export async function GET(req: Request, { params }: { params: Promise<{ provider: string }> }) {
  const { provider } = await params;
  const ws = await workspace();
  if (!ws) return unauthorized();
  if (!isProvider(provider) || !availableProviders().includes(provider)) return NextResponse.json({ error: "Not available." }, { status: 404 });
  if (ws.member) return NextResponse.json({ error: "Only the team owner can connect accounting apps." }, { status: 403 });
  if (!ws.perks.integrations) return upgradeRequired("Sending to accounting apps");
  const state = randomBytes(24).toString("base64url");
  const res = NextResponse.redirect(authorizeUrl(provider, state));
  // lax: sent when the provider redirects back. The callback refuses a return this browser didn't start.
  res.cookies.set("accounting_state", state, { httpOnly: true, sameSite: "lax", secure: new URL(req.url).protocol === "https:", path: `/api/accounting/${provider}`, maxAge: 600 });
  return res;
}

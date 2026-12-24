import { NextResponse } from "next/server";
import { inboundDomain, renewAddress } from "@/lib/inbound";
import { integrations } from "@/lib/integrations-db";
import { unauthorized, upgradeRequired, workspace } from "@/lib/owner";
import { logRepoError, toRepoError } from "@/lib/repo/errors";

/** POST: makes the workspace's invoice email address, or replaces it with a new one. */
export async function POST() {
  const ws = await workspace();
  if (!ws) return unauthorized();
  if (!inboundDomain() || !integrations.client) return NextResponse.json({ error: "Not available." }, { status: 404 });
  if (ws.member) return NextResponse.json({ error: "Only the team owner can change the address." }, { status: 403 });
  if (!ws.perks.integrations) return upgradeRequired("Emailing invoices in");
  try {
    await renewAddress(ws.ownerId);
    return NextResponse.json({ ok: true });
  } catch (e) {
    logRepoError(toRepoError("renew_inbound_address", e));
    return NextResponse.json({ error: "That didn't work. Try again shortly." }, { status: 503 });
  }
}

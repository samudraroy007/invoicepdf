import { NextResponse } from "next/server";
import { disconnect, isProvider } from "@/lib/accounting";
import { integrations } from "@/lib/integrations-db";
import { unauthorized, workspace } from "@/lib/owner";
import { logRepoError, toRepoError } from "@/lib/repo/errors";

/** DELETE: disconnects it. Allowed on any plan, so a downgraded customer can still remove their connection. */
export async function DELETE(_: Request, { params }: { params: Promise<{ provider: string }> }) {
  const { provider } = await params;
  const ws = await workspace();
  if (!ws || !integrations.client) return unauthorized();
  if (ws.member) return NextResponse.json({ error: "Only the team owner can disconnect accounting apps." }, { status: 403 });
  if (!isProvider(provider)) return NextResponse.json({ error: "Not found" }, { status: 404 });
  try {
    await disconnect(ws.ownerId, provider);
    return NextResponse.json({ ok: true });
  } catch (e) {
    logRepoError(toRepoError("disconnect_accounting", e));
    return NextResponse.json({ error: "That didn't work. Try again shortly." }, { status: 503 });
  }
}

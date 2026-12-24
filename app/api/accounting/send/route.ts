import { NextResponse } from "next/server";
import { AccountingError, availableProviders, isProvider, MAX_SEND, sendBills } from "@/lib/accounting";
import { isId } from "@/lib/db";
import { unauthorized, upgradeRequired, workspace } from "@/lib/owner";
import { logRepoError, toRepoError } from "@/lib/repo/errors";

/** POST {provider, ids}: creates a bill for each reviewed invoice in the connected books. Answers per invoice. */
export async function POST(req: Request) {
  const ws = await workspace();
  if (!ws) return unauthorized();
  if (!ws.perks.integrations) return upgradeRequired("Sending to accounting apps");
  const body = await req.json().catch(() => null);
  if (!isProvider(body?.provider) || !availableProviders().includes(body.provider)) return NextResponse.json({ error: "Not available." }, { status: 404 });
  const ids: string[] = Array.isArray(body.ids) ? [...new Set<string>(body.ids.filter((x: unknown) => typeof x === "string" && isId(x)))] : [];
  if (!ids.length || ids.length > MAX_SEND) return NextResponse.json({ error: `Send between 1 and ${MAX_SEND} invoices at a time.` }, { status: 400 });
  try {
    return NextResponse.json({ results: await sendBills(ws.ownerId, body.provider, ids) });
  } catch (e) {
    if (e instanceof AccountingError) return NextResponse.json({ error: e.message }, { status: 409 });
    logRepoError(toRepoError("send_bills", e));
    return NextResponse.json({ error: "That didn't work. Try again shortly." }, { status: 503 });
  }
}

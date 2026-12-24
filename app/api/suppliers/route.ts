import { NextResponse } from "next/server";
import { unauthorized, upgradeRequired, workspace } from "@/lib/owner";
import { repo } from "@/lib/repo";
import { logRepoError, toRepoError } from "@/lib/repo/errors";
import { dupKey } from "@/lib/validate";

/** POST {supplier, account}: remembers the account/ledger every bill from this supplier goes to; an empty account forgets it. */
export async function POST(req: Request) {
  const ws = await workspace();
  if (!ws) return unauthorized();
  if (!ws.perks.integrations) return upgradeRequired("Supplier accounts");
  const body = await req.json().catch(() => null);
  const key = typeof body?.supplier === "string" ? dupKey(body.supplier) : "";
  const account = typeof body?.account === "string" ? body.account.trim() : null;
  if (!key || key.length > 500) return NextResponse.json({ error: "This invoice needs a supplier name first." }, { status: 400 });
  if (account === null || account.length > 200) return NextResponse.json({ error: "Enter an account of up to 200 characters." }, { status: 400 });
  try {
    await repo.setSupplierAccount(ws.ownerId, key, account || null);
    return NextResponse.json({ ok: true });
  } catch (e) {
    logRepoError(toRepoError("set_supplier_account", e));
    return NextResponse.json({ error: "Couldn't save right now. Try again shortly.", retry: true }, { status: 503 });
  }
}

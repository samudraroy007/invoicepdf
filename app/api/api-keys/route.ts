import { NextResponse } from "next/server";
import { z } from "zod";
import { createApiKey, listApiKeys, revokeApiKey } from "@/lib/api-keys";
import { isId } from "@/lib/db";
import { unauthorized, upgradeRequired, workspace, workspaceDb } from "@/lib/owner";
import { logRepoError, toRepoError } from "@/lib/repo/errors";

const busy = () => NextResponse.json({ error: "Couldn't save right now. Try again shortly.", retry: true }, { status: 503 });

/** Only the plan owner, signed in with a browser session (lib/auth.ts keeps API keys off this route), manages keys. */
async function owner() {
  const ws = await workspace();
  if (!ws || ws.ownerId === "local") return { error: unauthorized() };
  if (ws.member) return { error: NextResponse.json({ error: "Only the team owner can manage API keys." }, { status: 403 }) };
  if (!ws.perks.api) return { error: upgradeRequired("API access", "API or Business") };
  return { userId: ws.userId };
}

export async function GET() {
  const o = await owner();
  if ("error" in o) return o.error;
  try {
    return NextResponse.json({ keys: await listApiKeys(workspaceDb.client(), o.userId) });
  } catch (e) {
    logRepoError(toRepoError("list_api_keys", e));
    return busy();
  }
}

/** POST {name}: the new key is in this response only. */
export async function POST(req: Request) {
  const o = await owner();
  if ("error" in o) return o.error;
  const name = z.string().trim().min(1).max(80).safeParse((await req.json().catch(() => null))?.name);
  if (!name.success) return NextResponse.json({ error: "Give the key a name (up to 80 characters)." }, { status: 400 });
  try {
    const { key, row } = await createApiKey(workspaceDb.client(), o.userId, name.data);
    return NextResponse.json({ key, ...row }, { status: 201 });
  } catch (e) {
    logRepoError(toRepoError("create_api_key", e));
    return busy();
  }
}

/** DELETE {id}: the key stops working at once. */
export async function DELETE(req: Request) {
  const o = await owner();
  if ("error" in o) return o.error;
  const id = (await req.json().catch(() => null))?.id;
  if (typeof id !== "string" || !isId(id)) return NextResponse.json({ error: "Not found" }, { status: 404 });
  try {
    await revokeApiKey(workspaceDb.client(), o.userId, id);
    return NextResponse.json({ ok: true });
  } catch (e) {
    logRepoError(toRepoError("revoke_api_key", e));
    return busy();
  }
}

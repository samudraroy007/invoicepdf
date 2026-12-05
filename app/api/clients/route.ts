import { NextResponse } from "next/server";
import { isId } from "@/lib/db";
import { unauthorized, upgradeRequired, workspace } from "@/lib/owner";
import { repo } from "@/lib/repo";
import { logRepoError, RepoError, toRepoError } from "@/lib/repo/errors";

const busy = () => NextResponse.json({ error: "Couldn't save right now. Try again shortly.", retry: true }, { status: 503 });

/** The workspace's client folders (Pro and Business). */
export async function GET() {
  const ws = await workspace();
  if (!ws) return unauthorized();
  return NextResponse.json(ws.perks.clientFolders ? await repo.listClients(ws.ownerId) : []);
}

/** POST {name}: a new client folder. */
export async function POST(req: Request) {
  const ws = await workspace();
  if (!ws) return unauthorized();
  if (!ws.perks.clientFolders) return upgradeRequired("Client folders");
  const name = (await req.json().catch(() => null))?.name;
  if (typeof name !== "string" || !name.trim() || name.trim().length > 120) return NextResponse.json({ error: "Enter a client name of up to 120 characters." }, { status: 400 });
  try {
    return NextResponse.json(await repo.addClient(ws.ownerId, name), { status: 201 });
  } catch (e) {
    if (e instanceof RepoError && e.code === "conflict") return NextResponse.json({ error: "You already have a client with that name." }, { status: 409 });
    logRepoError(toRepoError("add_client", e));
    return busy();
  }
}

/** DELETE {id}: removes the folder; its documents stay, unfiled. */
export async function DELETE(req: Request) {
  const ws = await workspace();
  if (!ws) return unauthorized();
  const id = (await req.json().catch(() => null))?.id;
  if (typeof id !== "string" || !isId(id)) return NextResponse.json({ error: "Not found" }, { status: 404 });
  try {
    await repo.deleteClient(ws.ownerId, id);
    return NextResponse.json({ ok: true });
  } catch (e) {
    logRepoError(toRepoError("delete_client", e));
    return busy();
  }
}

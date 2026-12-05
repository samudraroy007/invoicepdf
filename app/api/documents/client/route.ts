import { NextResponse } from "next/server";
import { isId } from "@/lib/db";
import { unauthorized, upgradeRequired, workspace } from "@/lib/owner";
import { repo } from "@/lib/repo";
import { logRepoError, RepoError, toRepoError } from "@/lib/repo/errors";

/** POST {ids, clientId}: files the workspace's documents among `ids` under one of its clients, or none (clientId null). */
export async function POST(req: Request) {
  const ws = await workspace();
  if (!ws) return unauthorized();
  if (!ws.perks.clientFolders) return upgradeRequired("Client folders");
  const body = await req.json().catch(() => null);
  const ids: string[] = Array.isArray(body?.ids) ? body.ids.filter((x: unknown) => typeof x === "string" && isId(x)) : [];
  const clientId = body?.clientId ?? null;
  if (clientId !== null && (typeof clientId !== "string" || !isId(clientId))) return NextResponse.json({ error: "Choose a client." }, { status: 400 });
  try {
    return NextResponse.json({ moved: (await repo.setDocumentsClient(ws.ownerId, ids, clientId)).length });
  } catch (e) {
    const err = toRepoError("set_documents_client", e);
    // Another workspace's client id (foreign key 23503) reads the same as a deleted one.
    if ((e instanceof RepoError && e.code === "not_found") || err.sqlState === "23503") return NextResponse.json({ error: "That client no longer exists." }, { status: 404 });
    logRepoError(err);
    return NextResponse.json({ error: "Couldn't move them right now. Try again shortly.", retry: true }, { status: 503 });
  }
}

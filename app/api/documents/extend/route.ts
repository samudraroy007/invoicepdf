import { NextResponse } from "next/server";
import { isId } from "@/lib/db";
import { ownerId, unauthorized } from "@/lib/owner";
import { repo } from "@/lib/repo";
import { logRepoError, toRepoError } from "@/lib/repo/errors";
import { expiryFrom } from "@/lib/retention";

/** POST {ids}: keeps the signed-in user's documents among `ids` for a full retention period from now. Others' ids are ignored. */
export async function POST(req: Request) {
  const owner = await ownerId();
  if (!owner) return unauthorized();
  const body = await req.json().catch(() => null);
  const ids: string[] = Array.isArray(body?.ids) ? body.ids.filter((x: unknown) => typeof x === "string" && isId(x)) : [];
  const expiresAt = expiryFrom();
  try {
    const extended = await repo.extendDocuments(owner, ids, expiresAt);
    return NextResponse.json({ extended: extended.length, expiresAt });
  } catch (e) {
    logRepoError(toRepoError("extend_documents", e));
    return NextResponse.json({ error: "Couldn't extend right now. Try again shortly.", retry: true }, { status: 503 });
  }
}

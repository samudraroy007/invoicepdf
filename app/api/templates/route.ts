import { NextResponse } from "next/server";
import { isId } from "@/lib/db";
import { templateError } from "@/lib/export-formats";
import { unauthorized, upgradeRequired, workspace } from "@/lib/owner";
import { repo } from "@/lib/repo";
import { logRepoError, RepoError, toRepoError } from "@/lib/repo/errors";
import type { TemplateColumn } from "@/lib/schema";

/** POST {id?, name, columns: [{field, header}]}: creates or replaces a saved export template (Pro and Business). */
export async function POST(req: Request) {
  const ws = await workspace();
  if (!ws) return unauthorized();
  if (!ws.perks.templates) return upgradeRequired("Saved export templates");
  const body = await req.json().catch(() => null);
  const problem = templateError(body?.name, body?.columns);
  if (problem) return NextResponse.json({ error: problem }, { status: 400 });
  if (body.id !== undefined && (typeof body.id !== "string" || !isId(body.id))) return NextResponse.json({ error: "Not found" }, { status: 404 });
  // Only the known keys are kept, so nothing else the browser sent is stored.
  const columns: TemplateColumn[] = body.columns.map((c: TemplateColumn) => ({ field: c.field, header: c.header.trim() }));
  try {
    return NextResponse.json(await repo.saveTemplate(ws.ownerId, { id: body.id, name: body.name, columns }));
  } catch (e) {
    if (e instanceof RepoError && e.code === "conflict") return NextResponse.json({ error: "You already have a template with that name." }, { status: 409 });
    if (e instanceof RepoError && e.code === "not_found") return NextResponse.json({ error: "That template no longer exists." }, { status: 404 });
    logRepoError(toRepoError("save_template", e));
    return NextResponse.json({ error: "Couldn't save right now. Try again shortly.", retry: true }, { status: 503 });
  }
}

export async function DELETE(req: Request) {
  const ws = await workspace();
  if (!ws) return unauthorized();
  const id = (await req.json().catch(() => null))?.id;
  if (typeof id !== "string" || !isId(id)) return NextResponse.json({ error: "Not found" }, { status: 404 });
  try {
    await repo.deleteTemplate(ws.ownerId, id);
    return NextResponse.json({ ok: true });
  } catch (e) {
    logRepoError(toRepoError("delete_template", e));
    return NextResponse.json({ error: "Couldn't delete right now. Try again shortly.", retry: true }, { status: 503 });
  }
}

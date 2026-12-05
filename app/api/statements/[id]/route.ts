import { NextResponse } from "next/server";
import { startExtraction } from "@/lib/jobs";
import { unauthorized, workspace } from "@/lib/owner";
import { repo } from "@/lib/repo";
import { logRepoError, toRepoError } from "@/lib/repo/errors";
import { maskAccount, StatementSchema, validateStatement } from "@/lib/statement";

type Ctx = { params: Promise<{ id: string }> };
const notFound = () => NextResponse.json({ error: "Not found" }, { status: 404 });

export async function GET(_: Request, { params }: Ctx) {
  const ws = await workspace();
  if (!ws) return unauthorized();
  const doc = await repo.getStatement(ws.ownerId, (await params).id);
  return doc ? NextResponse.json(doc) : notFound();
}

/**
 * PATCH { statement, reviewed? }: saves corrections and re-runs the checks; reviewed: true marks it ready.
 * PATCH { action: "reprocess" }: reads the PDF again (replacing corrections). Refused while it is being processed.
 */
export async function PATCH(req: Request, { params }: Ctx) {
  const ws = await workspace();
  if (!ws) return unauthorized();
  const { id } = await params;
  const body = await req.json().catch(() => null);
  const now = new Date().toISOString();
  try {
    if (body?.action === "reprocess") {
      if (!ws.bank) return NextResponse.json({ error: "Bank statements are an add-on. Add it on the Plan and billing page." }, { status: 403 });
      const ok = await repo.updateStatement(ws.ownerId, id, (d) => {
        if (d.status === "queued" || d.status === "processing") return false;
        Object.assign(d, { status: "queued", error: null, updatedAt: now });
        return true;
      });
      if (ok === undefined) return notFound();
      if (!ok) return NextResponse.json({ error: "It's already being processed." }, { status: 409 });
      await startExtraction(ws.ownerId, [id], "bank_statement");
      return NextResponse.json({ ok: true });
    }
    const parsed = StatementSchema.safeParse(body?.statement);
    if (!parsed.success) return NextResponse.json({ error: "Some values aren't valid. Check the highlighted fields." }, { status: 400 });
    const statement = maskAccount(parsed.data);
    const r = await repo.updateStatement(ws.ownerId, id, (d) => {
      if (d.status === "queued" || d.status === "processing") return "busy" as const;
      const issues = validateStatement(statement);
      Object.assign(d, { statement, issues, updatedAt: now, status: body?.reviewed === true ? "ready" : "needs_review" });
      return "saved" as const;
    });
    if (r === undefined) return notFound();
    if (r === "busy") return NextResponse.json({ error: "Wait for processing to finish, then edit." }, { status: 409 });
    return NextResponse.json(await repo.getStatement(ws.ownerId, id));
  } catch (e) {
    logRepoError(toRepoError("update_statement", e));
    return NextResponse.json({ error: "Couldn't save right now. Try again shortly.", retry: true }, { status: 503 });
  }
}

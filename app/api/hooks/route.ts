import { NextResponse } from "next/server";
import { isId } from "@/lib/db";
import { integrations } from "@/lib/integrations-db";
import { unauthorized, upgradeRequired, workspace } from "@/lib/owner";
import { logRepoError, toRepoError } from "@/lib/repo/errors";
import { addWebhook, deleteWebhook, MAX_WEBHOOKS, testWebhook, urlProblem } from "@/lib/webhooks";

const bad = (error: string, status = 400) => NextResponse.json({ error }, { status });

/** Outgoing webhooks, managed like API keys: only the plan owner, with a browser session. */
async function run(req: Request, fn: (userId: string, body: { url?: unknown; id?: unknown; test?: unknown }) => Promise<NextResponse>) {
  const ws = await workspace();
  if (!ws || !integrations.client) return unauthorized();
  if (ws.member) return bad("Only the team owner can manage webhooks.", 403);
  if (!ws.perks.api) return upgradeRequired("Webhooks", "API or Business");
  try {
    return await fn(ws.userId, (await req.json().catch(() => null)) ?? {});
  } catch (e) {
    logRepoError(toRepoError("webhooks", e));
    return bad("That didn't work. Try again shortly.", 503);
  }
}

/** POST {url}: adds one; its signing secret is in this response only. POST {test: id}: sends a test event now. */
export const POST = (req: Request) => run(req, async (userId, { url, test }) => {
  if (test !== undefined) {
    const r = typeof test === "string" && isId(test) ? await testWebhook(userId, test) : null;
    return r ? NextResponse.json(r) : bad("Not found", 404);
  }
  const problem = urlProblem(url);
  if (problem) return bad(problem);
  const hook = await addWebhook(userId, url as string);
  return hook === "full" ? bad(`You can have up to ${MAX_WEBHOOKS} webhooks.`, 409) : NextResponse.json(hook, { status: 201 });
});

/** DELETE {id} */
export const DELETE = (req: Request) => run(req, async (userId, { id }) => {
  if (typeof id !== "string" || !isId(id)) return bad("Not found", 404);
  await deleteWebhook(userId, id);
  return NextResponse.json({ ok: true });
});

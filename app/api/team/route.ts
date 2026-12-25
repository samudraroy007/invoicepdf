import { NextResponse } from "next/server";
import { logRepoError, toRepoError } from "@/lib/repo/errors";
import { unauthorized, upgradeRequired, workspace } from "@/lib/owner";
import { currentUser } from "@/lib/supabase/server";
import { isId } from "@/lib/db";
import { acceptInvite, addMember, leaveTeam, listMembers, memberEmail, removeMember } from "@/lib/team";

const busy = () => NextResponse.json({ error: "Couldn't save right now. Try again shortly.", retry: true }, { status: 503 });

/** Only the owner of a plan with more than one user manages the team; members and other plans get 403. */
async function owner() {
  const ws = await workspace();
  if (!ws || ws.ownerId === "local") return { error: unauthorized() };
  if (ws.member) return { error: NextResponse.json({ error: "Only the team owner can manage members." }, { status: 403 }) };
  if (ws.perks.users < 2) return { error: upgradeRequired("Adding team members", "Starter, Pro, Business or API") };
  return { ws };
}

export async function GET() {
  const o = await owner();
  if ("error" in o) return o.error;
  const { ws } = o;
  try {
    return NextResponse.json({ members: await listMembers(ws.ownerId), seats: ws.perks.users });
  } catch (e) {
    logRepoError(toRepoError("list_members", e));
    return busy();
  }
}

/** POST {email}: invites a person. They join only after logging in with that email and accepting (PATCH). */
export async function POST(req: Request) {
  const o = await owner();
  if ("error" in o) return o.error;
  const { ws } = o;
  const parsed = memberEmail.safeParse((await req.json().catch(() => null))?.email);
  if (!parsed.success) return NextResponse.json({ error: "Enter a valid email address." }, { status: 400 });
  try {
    const r = await addMember(ws.ownerId, parsed.data, (await currentUser())?.email, ws.perks.users);
    if (r === "self") return NextResponse.json({ error: "That's your own email: you're already the owner." }, { status: 400 });
    if (r === "full") return NextResponse.json({ error: `Your plan includes ${ws.perks.users} users, and the team is full. Remove someone first.` }, { status: 409 });
    if (r === "taken") return NextResponse.json({ error: "That person is already in a team." }, { status: 409 });
    return NextResponse.json({ ok: true }, { status: 201 });
  } catch (e) {
    logRepoError(toRepoError("add_member", e));
    return busy();
  }
}

/** PATCH {accept: ownerId} joins the team that invited the signed-in person; {leave: true} declines or leaves. */
export async function PATCH(req: Request) {
  const user = await currentUser();
  if (!user?.email || !user.email_confirmed_at) return unauthorized(); // only a confirmed address proves whose invitation it is
  const body = await req.json().catch(() => null);
  try {
    if (body?.leave === true) await leaveTeam(user.email);
    else if (typeof body?.accept !== "string" || !isId(body.accept) || !(await acceptInvite(user.email, body.accept)))
      return NextResponse.json({ error: "That invitation is no longer available." }, { status: 404 });
    return NextResponse.json({ ok: true });
  } catch (e) {
    logRepoError(toRepoError("answer_invite", e));
    return busy();
  }
}

/** DELETE {email}: the person loses access to this workspace at their next request. */
export async function DELETE(req: Request) {
  const o = await owner();
  if ("error" in o) return o.error;
  const { ws } = o;
  const parsed = memberEmail.safeParse((await req.json().catch(() => null))?.email);
  if (!parsed.success) return NextResponse.json({ error: "Not found" }, { status: 404 });
  try {
    await removeMember(ws.ownerId, parsed.data);
    return NextResponse.json({ ok: true });
  } catch (e) {
    logRepoError(toRepoError("remove_member", e));
    return busy();
  }
}

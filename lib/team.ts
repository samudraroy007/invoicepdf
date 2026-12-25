// Team members (Business plan): emails the owner invited. A member signs in with their own account and works in the
// owner's workspace (lib/owner.ts resolves them). Supabase only; the local store has no accounts.
import "server-only";
import { z } from "zod";
import { toRepoError } from "./repo/errors.ts";
import { workspaceDb } from "./owner.ts";

const table = () => workspaceDb.client().from("team_members");
export const memberEmail = z.string().trim().toLowerCase().pipe(z.email()).pipe(z.string().max(254));

export async function listMembers(ownerId: string): Promise<string[]> {
  const { data, error } = await table().select("email").eq("owner_id", ownerId).order("created_at");
  if (error) throw toRepoError("list_members", error);
  return (data as { email: string }[]).map((r) => r.email);
}

/**
 * Adds an email while the team has room (`seats` counts the owner). "full", "taken" (already in this or another team),
 * or "added". shortcut: count-then-insert, so two invites sent at the same instant could pass a full team by one; add a
 * database check if that is ever seen.
 */
export async function addMember(ownerId: string, email: string, ownerEmail: string | undefined, seats: number): Promise<"added" | "full" | "taken" | "self"> {
  if (email === ownerEmail?.toLowerCase()) return "self";
  if ((await listMembers(ownerId)).length >= seats - 1) return "full";
  const { error } = await table().insert({ owner_id: ownerId, email });
  if (!error) return "added";
  const err = toRepoError("add_member", error);
  if (err.code === "conflict") return "taken";
  throw err;
}

export async function removeMember(ownerId: string, email: string) {
  const { error } = await table().delete().eq("owner_id", ownerId).eq("email", email);
  if (error) throw toRepoError("remove_member", error);
}

/** The invitation waiting for this confirmed email, with the inviter's address so the person can judge it. */
export async function pendingInvite(email: string): Promise<{ ownerId: string; from: string } | null> {
  const { data, error } = await table().select("owner_id").eq("email", email.toLowerCase()).is("accepted_at", null).limit(1);
  if (error) throw toRepoError("pending_invite", error);
  const ownerId = (data as { owner_id: string }[])[0]?.owner_id;
  if (!ownerId) return null;
  const { data: p, error: e } = await workspaceDb.client().from("profiles").select("email").eq("user_id", ownerId).limit(1);
  if (e) throw toRepoError("pending_invite", e);
  return { ownerId, from: (p as { email: string | null }[])[0]?.email ?? "an unknown account" };
}

/** Joins the team the person was shown. ownerId stops a newer invitation from being accepted in its place. False: it is gone. */
export async function acceptInvite(email: string, ownerId: string): Promise<boolean> {
  const { data, error } = await table().update({ accepted_at: new Date().toISOString() }).eq("email", email.toLowerCase()).eq("owner_id", ownerId).is("accepted_at", null).select("email");
  if (error) throw toRepoError("accept_invite", error);
  return (data as unknown[]).length > 0;
}

/** Declines an invitation, or leaves a joined team. */
export async function leaveTeam(email: string) {
  const { error } = await table().delete().eq("email", email.toLowerCase());
  if (error) throw toRepoError("leave_team", error);
}

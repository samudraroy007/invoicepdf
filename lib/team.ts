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


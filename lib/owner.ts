// Who owns the documents a request may touch. The id comes only from the verified Supabase session, never from the
// request body, query string or any client-supplied value.
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { NextResponse } from "next/server";
import { cache } from "react";
import { apiKeyOwner, bearerKey } from "./api-keys.ts";
import { entitledSubscription, priceKeyOf } from "./billing.ts";
import { defaultStore } from "./env.ts";
import { PERKS, perksOf, type Perks, type PlanId } from "./pricing.ts";
import { supabaseAdmin } from "./supabase/admin.ts";
import { authConfigured } from "./supabase/config.ts";
import { currentUser } from "./supabase/server.ts";

/** Owner of the local single-user workspace (development without Supabase settings). Never a Supabase user id. */
export const LOCAL_OWNER = "local";

/**
 * ownerId: whose documents, clients, templates and page allowance this request uses. A team member gets their team
 * owner's id while that owner's plan allows more than one user; otherwise everyone is their own owner.
 * userId: the person signed in (billing, profile and account deletion stay theirs alone).
 */
/** bank: the bank statements add-on is part of the (owner's) plan. */
export type Workspace = { ownerId: string; userId: string; member: boolean; plan: PlanId | null; perks: Perks; bank: boolean };

/** Tests swap the client. */
export const workspaceDb = { client: supabaseAdmin };

export const billed = () => (process.env.DATA_STORE || defaultStore()) === "supabase";

/** A lookup failure gives the free perks for this request, never an error: perks only add features, page limits are enforced by the queue. */
async function planOf(userId: string): Promise<{ plan: PlanId | null; bank: boolean }> {
  try {
    const sub = await entitledSubscription(workspaceDb.client, userId);
    return { plan: sub?.plan ?? null, bank: !!sub && !!priceKeyOf(sub.provider_plan_id)?.bank };
  } catch {
    console.error("[workspace] plan lookup failed");
    return { plan: null, bank: false };
  }
}

/** The team this verified email has joined (an invitation counts only once accepted), if any. A lookup failure means "no team": the user keeps their own workspace. */
async function teamOwnerOf(email: string): Promise<string | null> {
  const { data, error } = await workspaceDb.client().from("team_members").select("owner_id").eq("email", email.toLowerCase()).not("accepted_at", "is", null).limit(1);
  if (error) console.error("[workspace] team lookup failed");
  return (data as { owner_id: string }[] | null)?.[0]?.owner_id ?? null;
}

/** The signed-in user's workspace, or null. cache(): once per server render; route handlers re-check every call. */
export const workspace = cache(async (): Promise<Workspace | null> => {
  // Local single-user development has no billing: everything is unlocked so every screen can be tried.
  if (!authConfigured()) return process.env.NODE_ENV === "production" ? null : { ownerId: LOCAL_OWNER, userId: LOCAL_OWNER, member: false, plan: null, perks: PERKS.business, bank: true };
  // An API key acts as its owner, only while the owner's plan includes the API. The proxy lets keys reach only the
  // document, statement and export routes; a cookie session is ignored when a key is sent.
  const key = bearerKey(await Promise.resolve().then(headers).then((h) => h.get("authorization"), () => null)) // no request scope (scripts, tests): no key;
  if (key && billed()) {
    const owner = await apiKeyOwner(workspaceDb.client(), key).catch(() => null);
    if (!owner) return null;
    const { plan, bank } = await planOf(owner);
    return perksOf(plan).api ? { ownerId: owner, userId: owner, member: false, plan, perks: perksOf(plan), bank } : null;
  }
  const user = await currentUser();
  if (!user) return null;
  if (!billed()) return { ownerId: user.id, userId: user.id, member: false, plan: null, perks: perksOf(null), bank: false };
  // Only a confirmed email can claim an invitation: an unverified sign-up with someone else's address gets nothing.
  const [team, own] = await Promise.all([user.email && user.email_confirmed_at ? teamOwnerOf(user.email) : null, planOf(user.id)]);
  if (team && team !== user.id) {
    const { plan, bank } = await planOf(team);
    if (perksOf(plan).users > 1) return { ownerId: team, userId: user.id, member: true, plan, perks: perksOf(plan), bank };
  }
  return { ownerId: user.id, userId: user.id, member: false, plan: own.plan, perks: perksOf(own.plan), bank: own.bank };
});

/** The workspace owner's id for this request, or null. Without Supabase settings: LOCAL_OWNER in development, null in production. */
export async function ownerId(): Promise<string | null> {
  return (await workspace())?.ownerId ?? null;
}

export const unauthorized = () => NextResponse.json({ error: "Log in to use this." }, { status: 401 });
export const upgradeRequired = (what: string, plans = "Pro or Business") => NextResponse.json({ error: `${what} needs the ${plans} plan. Upgrade on the Plan and billing page.` }, { status: 403 });

/** For /app server pages: the proxy already sends signed-out visitors to login; this is the second check. */
export async function pageOwner(): Promise<string> {
  return (await ownerId()) ?? redirect("/login");
}

/** pageOwner() with the plan and team details. */
export async function pageWorkspace(): Promise<Workspace> {
  return (await workspace()) ?? redirect("/login");
}

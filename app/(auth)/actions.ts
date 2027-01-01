"use server";
import { headers } from "next/headers";
import { deleteAccount as removeAccount } from "@/lib/account";
import * as auth from "@/lib/auth";
import { logRepoError, toRepoError } from "@/lib/repo/errors";
import { authConfigured } from "@/lib/supabase/config";
import { supabaseServer } from "@/lib/supabase/server";
import { recordTermsAccepted } from "@/lib/terms";

/** Where email links point. Set NEXT_PUBLIC_SITE_URL in production; Supabase also checks it against its redirect allow-list. */
async function site() {
  if (process.env.NEXT_PUBLIC_SITE_URL) return process.env.NEXT_PUBLIC_SITE_URL.replace(/\/$/, "");
  const h = await headers();
  return `${h.get("x-forwarded-proto") ?? "http"}://${h.get("host")}`;
}

const NOT_CONFIGURED: auth.AuthState = { error: "Accounts aren't set up on this server yet (Supabase settings are missing). Nothing was sent." };

// These actions return where to go and the browser opens it (components/leave.tsx). Don't use redirect() here: it makes the
// server fetch the next page from its own public address before the browser gets anything.

async function run(flow: (sb: Awaited<ReturnType<typeof supabaseServer>>) => Promise<auth.AuthState>): Promise<auth.AuthState> {
  if (!authConfigured()) return NOT_CONFIGURED;
  return flow(await supabaseServer());
}

export async function signUp(_: auth.AuthState, form: FormData) { const s = await site(); return run((sb) => auth.signUp(sb, form, s)); }
export async function logIn(_: auth.AuthState, form: FormData) { return run((sb) => auth.logIn(sb, form)); }
export async function resendVerification(_: auth.AuthState, form: FormData) { const s = await site(); return run((sb) => auth.resendVerification(sb, form, s)); }
export async function requestPasswordReset(_: auth.AuthState, form: FormData) { const s = await site(); return run((sb) => auth.requestPasswordReset(sb, form, s)); }
export async function setNewPassword(_: auth.AuthState, form: FormData) { return run((sb) => auth.setNewPassword(sb, form)); }

export async function logOut(): Promise<string> {
  if (authConfigured()) await (await supabaseServer()).auth.signOut();
  return "/login?signed_out=1";
}

/** Records that the signed-in person ticked the box: which version of the Terms, and when. */
export async function acceptTerms(form: FormData): Promise<string> {
  if (!authConfigured()) return "/app";
  if (form.get("agree") !== "on") return "/accept-terms?error=tick";
  const { data } = await (await supabaseServer()).auth.getUser();
  if (!data.user) return "/login";
  const saved = await recordTermsAccepted(data.user.id).then(() => true, (e) => (logRepoError(toRepoError("accept_terms", e)), false));
  return saved ? "/app" : "/accept-terms?error=save";
}

/** Saves the display name. The row is chosen by the verified session user, never by anything the browser sends; RLS enforces it again. */
export async function updateProfile(_: auth.AuthState, form: FormData): Promise<auth.AuthState> {
  if (!authConfigured()) return NOT_CONFIGURED;
  const p = auth.parse(auth.schemas.profile, form);
  if ("state" in p) return p.state;
  const sb = await supabaseServer();
  const { data } = await sb.auth.getUser();
  if (!data.user) return { error: "Your session has ended. Log in again." };
  const { data: rows, error } = await sb.from("profiles").update({ full_name: p.data.name }).eq("user_id", data.user.id).select("user_id");
  if (error || !rows?.length) return { error: "Couldn't save your profile. Try again." };
  return { message: "Profile saved." };
}

/**
 * Permanently deletes the signed-in user's account and data. The user is the verified session user, never anything the
 * browser sends; typing the account's email is the confirmation (works for password and Google sign-ins alike).
 */
export async function deleteAccount(_: auth.AuthState, form: FormData): Promise<auth.AuthState> {
  if (!authConfigured()) return NOT_CONFIGURED;
  const sb = await supabaseServer();
  const { data } = await sb.auth.getUser();
  const user = data.user;
  if (!user) return { error: "Your session has ended. Log in again." };
  const typed = String(form.get("confirm") ?? "").trim().toLowerCase();
  if (!user.email || typed !== user.email.toLowerCase()) return { fields: { confirm: "Type your account email exactly to confirm." } };
  try {
    await removeAccount(user.id);
  } catch (e) {
    logRepoError(toRepoError("delete_account", e));
    return { error: "Your account couldn't be fully deleted. Try again shortly, or contact support if this keeps happening." };
  }
  await sb.auth.signOut().catch(() => {}); // the user is gone; only the session cookie is left to clear
  return { redirect: "/login?account_deleted=1" };
}

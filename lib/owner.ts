// Who owns the documents a request may touch. The id comes only from the verified Supabase session, never from the
// request body, query string or any client-supplied value.
import { redirect } from "next/navigation";
import { NextResponse } from "next/server";
import { authConfigured } from "./supabase/config.ts";
import { currentUser } from "./supabase/server.ts";

/** Owner of the local single-user workspace (development without Supabase settings). Never a Supabase user id. */
export const LOCAL_OWNER = "local";

/** The signed-in user's id, or null. Without Supabase settings: LOCAL_OWNER in development, null in production. */
export async function ownerId(): Promise<string | null> {
  if (!authConfigured()) return process.env.NODE_ENV === "production" ? null : LOCAL_OWNER;
  return (await currentUser())?.id ?? null;
}

export const unauthorized = () => NextResponse.json({ error: "Log in to use this." }, { status: 401 });

/** For /app server pages: the proxy already sends signed-out visitors to login; this is the second check. */
export async function pageOwner(): Promise<string> {
  return (await ownerId()) ?? redirect("/login");
}

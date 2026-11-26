import { NextResponse } from "next/server";
import { oauthCallback } from "@/lib/auth";
import { authConfigured } from "@/lib/supabase/config";
import { supabaseServer } from "@/lib/supabase/server";

/** Where Supabase sends the browser after Google sign-in. The session cookies set during the exchange ride on the redirect. */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const to = authConfigured() ? await oauthCallback(await supabaseServer(), url.searchParams) : "/login?error=oauth";
  return NextResponse.redirect(new URL(to, url.origin));
}

import { NextResponse } from "next/server";
import { confirmLink, safeNext } from "@/lib/auth";
import { authConfigured } from "@/lib/supabase/config";
import { supabaseServer } from "@/lib/supabase/server";

/** Target of verification and password-reset emails: turns the link into a session, then continues to `next`. */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const ok = authConfigured() && (await confirmLink(await supabaseServer(), url.searchParams));
  return NextResponse.redirect(new URL(ok ? safeNext(url.searchParams.get("next")) : "/login?error=link", url.origin));
}

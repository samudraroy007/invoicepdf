import { NextResponse } from "next/server";
import { ACTIVITY_COOKIE_NAME } from "@/lib/paths";
import { sessionClient } from "@/lib/supabase";

// scope "local": signs out this admin session only, not the person's InvoicePulls session on other sites or devices.
export async function POST() {
  const supabase = await sessionClient();
  await supabase.auth.signOut({ scope: "local" }).catch((e: Error) => console.error(`[admin logout] ${e.message}`));
  const res = NextResponse.json({ success: true });
  res.cookies.set(ACTIVITY_COOKIE_NAME, "", { path: "/", maxAge: 0 });
  return res;
}

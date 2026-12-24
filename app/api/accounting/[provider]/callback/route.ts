import { NextRequest, NextResponse } from "next/server";
import { AccountingError, availableProviders, connect, isProvider } from "@/lib/accounting";
import { workspace } from "@/lib/owner";
import { logRepoError, toRepoError } from "@/lib/repo/errors";

/** The provider's OAuth return. Always ends on Settings, so the one-time code never stays in the address bar. */
export async function GET(req: NextRequest, { params }: { params: Promise<{ provider: string }> }) {
  const { provider } = await params;
  const back = (outcome: string) => {
    const res = NextResponse.redirect(new URL("/app/settings#accounting", process.env.NEXT_PUBLIC_SITE_URL || req.url));
    // A cookie, not the URL: a crafted link must not be able to put words on our page.
    res.cookies.set("accounting_result", outcome, { httpOnly: true, sameSite: "lax", path: "/app/settings", maxAge: 20 });
    res.cookies.set("accounting_state", "", { path: `/api/accounting/${provider}`, maxAge: 0 });
    return res;
  };
  const ws = await workspace();
  if (!ws || ws.member || !ws.perks.integrations || !isProvider(provider) || !availableProviders().includes(provider)) return back("Not available.");
  const query = req.nextUrl.searchParams;
  const state = req.cookies.get("accounting_state")?.value;
  if (!state || query.get("state") !== state) return back("That connection attempt expired. Try again.");
  if (!query.get("code")) return back("Nothing was connected.");
  try {
    await connect(ws.ownerId, provider, query);
    return back("connected");
  } catch (e) {
    if (e instanceof AccountingError) return back(e.message);
    logRepoError(toRepoError("connect_accounting", e));
    return back("That didn't work. Try again shortly.");
  }
}

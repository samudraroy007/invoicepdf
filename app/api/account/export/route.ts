import { NextResponse } from "next/server";
import { unauthorized, workspace } from "@/lib/owner";
import { repo } from "@/lib/repo";
import { logRepoError, toRepoError } from "@/lib/repo/errors";
import { currentUser, supabaseServer } from "@/lib/supabase/server";

/** GET: everything stored about the signed-in person as one JSON file. A team member gets only their profile: the documents belong to the team owner. */
export async function GET() {
  const ws = await workspace();
  if (!ws) return unauthorized();
  try {
    let profile: unknown = null;
    if (ws.userId !== "local") {
      const user = await currentUser();
      const { data, error } = await (await supabaseServer()).from("profiles").select("*").eq("user_id", ws.userId).maybeSingle(); // RLS: own row only
      if (error) throw error;
      profile = { email: user?.email ?? null, ...data };
    }
    const id = ws.ownerId;
    const [invoices, statements, exports, clients, templates, supplierAccounts] = ws.member ? [] : await Promise.all([
      repo.listDocuments(id), repo.listStatements(id), repo.listExports(id), repo.listClients(id), repo.listTemplates(id), repo.listSupplierAccounts(id),
    ]);
    const body = {
      exportedAt: new Date().toISOString(),
      note: ws.member ? "You are a member of a team. Its documents belong to the team owner." : "Original PDFs can be opened and saved from the Documents page.",
      profile, invoices, statements, exports, clients, templates,
      supplierAccounts: Object.fromEntries(supplierAccounts ?? []),
    };
    return new Response(JSON.stringify(body, null, 2), {
      headers: { "Content-Type": "application/json; charset=utf-8", "Content-Disposition": `attachment; filename="my-data-${body.exportedAt.slice(0, 10)}.json"`, "Cache-Control": "private, no-store" },
    });
  } catch (e) {
    logRepoError(toRepoError("account_export", e));
    return NextResponse.json({ error: "Your data couldn't be collected right now. Try again shortly." }, { status: 503 });
  }
}

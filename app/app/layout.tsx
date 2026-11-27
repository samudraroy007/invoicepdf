import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { BRAND } from "@/lib/brand";
import { Search } from "lucide-react";
import { Sidebar } from "@/components/Sidebar";
import { authConfigured } from "@/lib/supabase/config";
import { currentUser } from "@/lib/supabase/server";

// Private workspace: keep it out of search results.
export const metadata: Metadata = { title: { default: `Dashboard · ${BRAND.name}`, template: `%s · ${BRAND.name}` }, robots: { index: false, follow: false } };

export default async function AppLayout({ children }: LayoutProps<"/app">) {
  // The proxy already redirects signed-out visitors; this re-checks with the Auth server in case it was bypassed.
  const user = authConfigured() ? await currentUser() : null;
  if (authConfigured() && !user) redirect("/login?next=/app");
  return (
    <div className="min-h-screen bg-canvas md:p-4">
      <div className="mx-auto flex min-h-screen max-w-[1440px] overflow-clip bg-panel md:min-h-[calc(100vh-32px)] md:rounded-2xl md:border md:border-line md:shadow-sm">
        <Sidebar account={user ? { email: user.email ?? "", name: String(user.user_metadata?.full_name ?? "") } : null} />
        <div className="flex min-w-0 flex-1 flex-col">
          <header className="flex items-center gap-3 border-b border-line px-4 py-3 md:px-6">
            <form action="/app/documents" className="relative w-full max-w-sm" role="search">
              <Search className="absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted" aria-hidden />
              <input name="q" placeholder="Search supplier, invoice #, file…" aria-label="Search documents" className="input rounded-xl bg-side pl-9" />
            </form>
          </header>
          <main className="flex-1 px-4 pt-6 pb-24 md:px-8 md:pb-8">{children}</main>
        </div>
      </div>
    </div>
  );
}

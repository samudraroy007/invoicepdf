import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { Suspense, type ReactNode } from "react";
import { BRAND } from "@/lib/brand";
import { Search } from "lucide-react";
import { Sidebar } from "@/components/Sidebar";
import { authConfigured } from "@/lib/supabase/config";
import { currentUser } from "@/lib/supabase/server";
import Loading from "./loading";

// Private workspace: keep it out of search results.
export const metadata: Metadata = { title: { default: `Dashboard · ${BRAND.name}`, template: `%s · ${BRAND.name}` }, robots: { index: false, follow: false } };

/** The proxy already redirects signed-out visitors; this re-checks with the Auth server in case it was bypassed.
 * currentUser() is cached per render, so the sidebar, this gate and the page's own pageOwner() share one check. */
async function verifiedUser() {
  const user = authConfigured() ? await currentUser() : null;
  if (authConfigured() && !user) redirect("/login?next=/app");
  return user;
}

/** Renders the page only after the session is verified: nothing of the page is rendered or streamed before that. */
async function Verified({ children }: { children: ReactNode }) {
  await verifiedUser();
  return children;
}

async function AccountSidebar() {
  const user = await verifiedUser();
  return <Sidebar account={user ? { email: user.email ?? "", name: String(user.user_metadata?.full_name ?? "") } : null} />;
}

// Not async: the frame (navigation, search) holds no user data, so it streams at once with a loading placeholder while
// the Auth server answers. A failed check inside the stream becomes a client-side redirect to /login.
export default function AppLayout({ children }: LayoutProps<"/app">) {
  return (
    <div className="min-h-screen bg-canvas md:p-4">
      <div className="mx-auto flex min-h-screen max-w-[1440px] overflow-clip bg-panel md:min-h-[calc(100vh-32px)] md:rounded-2xl md:border md:border-line md:shadow-sm">
        <Suspense fallback={<Sidebar account={null} />}><AccountSidebar /></Suspense>
        <div className="flex min-w-0 flex-1 flex-col">
          <header className="flex items-center gap-3 border-b border-line px-4 py-3 md:px-6">
            <form action="/app/documents" className="relative w-full max-w-sm" role="search">
              <Search className="absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted" aria-hidden />
              <input name="q" placeholder="Search supplier, invoice #, file…" aria-label="Search documents" className="input rounded-xl bg-side pl-9" />
            </form>
          </header>
          <main className="flex-1 px-4 pt-6 pb-24 md:px-8 md:pb-8"><Suspense fallback={<Loading />}><Verified>{children}</Verified></Suspense></main>
        </div>
      </div>
    </div>
  );
}

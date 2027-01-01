import type { Metadata } from "next";
import Form from "next/form";
import { redirect } from "next/navigation";
import { Suspense, type ReactNode } from "react";
import { BRAND } from "@/lib/brand";
import { Search } from "lucide-react";
import { Sidebar } from "@/components/Sidebar";
import { ThemeToggle } from "@/components/ThemeToggle";
import { TeamInvite } from "@/components/WorkspaceSettings";
import { billed, workspace } from "@/lib/owner";
import { authConfigured } from "@/lib/supabase/config";
import { currentUser } from "@/lib/supabase/server";
import { pendingInvite } from "@/lib/team";
import { hasAcceptedTerms } from "@/lib/terms";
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
  const user = await verifiedUser();
  const [accepted, invite] = await Promise.all([
    user ? hasAcceptedTerms(user.id) : true,
    billed() && user?.email && user.email_confirmed_at ? pendingInvite(user.email).catch(() => null) : null,
    workspace(), // cached for this render: the page asks for it next
  ]);
  if (!accepted) redirect("/accept-terms");
  return <>{invite && <div className="mb-6"><TeamInvite invite={invite} /></div>}{children}</>;
}

async function AccountSidebar() {
  const user = await verifiedUser();
  return <Sidebar account={user ? { email: user.email ?? "", name: String(user.user_metadata?.full_name ?? "") } : null} />;
}

// Not async: the frame (navigation, search) holds no user data, so it streams at once with a loading placeholder while
// the Auth server answers. A failed check inside the stream becomes a client-side redirect to /login.
export default function AppLayout({ children }: LayoutProps<"/app">) {
  return (
    <div className="min-h-screen bg-canvas md:p-2">
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-30 focus:rounded-lg focus:bg-panel focus:px-3 focus:py-2">Skip to content</a>
      <div className="flex min-h-screen md:min-h-[calc(100vh-16px)]">
        <Suspense fallback={<Sidebar account={null} />}><AccountSidebar /></Suspense>
        <div className="flex min-w-0 flex-1 flex-col">
          <header className="flex items-center gap-3 px-4 pt-3 md:px-6">
            <Form action="/app/documents" className="relative w-full max-w-sm" role="search">
              <Search className="absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted" aria-hidden />
              <input name="q" placeholder="Search supplier, invoice #, file…" aria-label="Search documents" className="input rounded-full border-transparent pl-9" />
            </Form>
            <ThemeToggle className="ml-auto" />
          </header>
          <main id="main" className="flex-1 px-4 pt-6 pb-24 md:px-6 md:pb-6"><Suspense fallback={<Loading />}><Verified>{children}</Verified></Suspense></main>
        </div>
      </div>
    </div>
  );
}

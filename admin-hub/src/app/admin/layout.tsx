"use client";

import Link, { useLinkStatus } from "next/link";
import { usePathname } from "next/navigation";
import { Activity, CreditCard, LayoutGrid, LoaderCircle, LogOut, ScrollText, ShieldCheck, TriangleAlert, Users, type LucideIcon } from "lucide-react";
import { ThemeToggle } from "@/components/ThemeToggle";
import { Logo } from "@/components/ui";
import { clearAdminActivityClock, useInactivityLogout } from "@/hooks/useInactivityLogout";

const navItems = [
  { href: "/admin/dashboard", label: "Dashboard", short: "Dashboard", icon: LayoutGrid },
  { href: "/admin/customers", label: "Customers", short: "Customers", icon: Users },
  { href: "/admin/subscriptions", label: "Subscriptions", short: "Plans", icon: CreditCard },
  { href: "/admin/jobs", label: "Failed jobs", short: "Failed", icon: TriangleAlert },
  { href: "/admin/uptime", label: "Uptime", short: "Uptime", icon: Activity },
  { href: "/admin/admins", label: "Admin users", short: "Admins", icon: ShieldCheck },
  { href: "/admin/audit-log", label: "Audit log", short: "Audit", icon: ScrollText },
];

export default function AdminLayout({ children }: { children: React.ReactNode }) {
  const pathname = usePathname() ?? "";
  // Login and 2FA bring their own full-page layout, without the sidebar or inactivity tracking.
  if (pathname === "/admin/login" || pathname === "/admin/mfa") return <>{children}</>;
  return <AdminShell pathname={pathname}>{children}</AdminShell>;
}

/** The link's icon, or a spinner from the click until the page starts to show. */
function NavIcon({ icon: Icon, className }: { icon: LucideIcon; className: string }) {
  const { pending } = useLinkStatus();
  return pending ? <LoaderCircle className={`${className} animate-spin text-accent`} aria-hidden /> : <Icon className={className} aria-hidden />;
}

const countdown = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

function AdminShell({ children, pathname }: { children: React.ReactNode; pathname: string }) {
  const { showWarning, secondsLeft, staySignedIn, logoutNow } = useInactivityLogout();
  const active = (href: string) => pathname === href || pathname.startsWith(href + "/");

  const logout = async () => {
    clearAdminActivityClock();
    await fetch("/api/admin/logout", { method: "POST" });
    window.location.href = "/admin/login";
  };

  return (
    <div className="min-h-screen bg-canvas md:p-2">
      <div className="flex min-h-screen md:min-h-[calc(100vh-16px)]">
        <aside className="hidden w-60 shrink-0 flex-col overflow-y-auto rounded-2xl bg-panel p-4 md:sticky md:top-2 md:flex md:h-[calc(100vh-16px)]">
          <div className="mb-6 border-b border-line pb-4">
            <Logo />
          </div>
          <nav className="flex flex-col gap-0.5" aria-label="Admin navigation">
            {navItems.map(({ href, label, icon }) => (
              <Link
                key={href}
                href={href}
                aria-current={active(href) ? "page" : undefined}
                className={`flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm transition ${active(href) ? "bg-side font-medium text-ink" : "text-muted hover:bg-side/60 hover:text-ink"}`}
              >
                <NavIcon icon={icon} className="size-4" /> {label}
              </Link>
            ))}
          </nav>
          <div className="mt-auto border-t border-line pt-4">
            <button onClick={logout} className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-sm text-muted transition hover:bg-side/60 hover:text-ink">
              <LogOut className="size-4" aria-hidden /> Log out
            </button>
          </div>
        </aside>

        <div className="flex min-w-0 flex-1 flex-col">
          <header className="flex items-center gap-2 px-4 pt-3 md:px-6">
            <div className="md:hidden"><Logo /></div>
            <ThemeToggle className="ml-auto" />
            <button onClick={logout} className="grid size-9 place-items-center rounded-full bg-panel text-muted transition hover:text-ink md:hidden" aria-label="Log out" title="Log out">
              <LogOut className="size-4" aria-hidden />
            </button>
          </header>
          <main className="flex-1 px-4 pt-6 pb-24 md:px-6 md:pb-6">{children}</main>
        </div>
      </div>

      <nav className="fixed inset-x-0 bottom-0 z-10 flex border-t border-line bg-panel md:hidden" aria-label="Admin navigation">
        {navItems.map(({ href, short, icon }) => (
          <Link key={href} href={href} aria-current={active(href) ? "page" : undefined} className={`flex flex-1 flex-col items-center gap-0.5 py-2 text-[11px] ${active(href) ? "text-ink" : "text-muted"}`}>
            <NavIcon icon={icon} className="size-5" /> {short}
          </Link>
        ))}
      </nav>

      {showWarning && (
        // showModal: it must sit above a ConfirmButton dialog that is still open.
        <dialog
          ref={(d) => { if (d && !d.open) d.showModal(); }}
          onCancel={(e) => e.preventDefault()}
          className="dialog max-w-sm"
          role="alertdialog"
          aria-labelledby="idle-title"
          aria-describedby="idle-desc"
        >
          <div className="p-5">
            <h2 id="idle-title" className="text-base font-semibold">
              Session expiring
            </h2>
            <p id="idle-desc" className="mt-2 text-sm text-muted">
              You&apos;ll be signed out in <span className="font-semibold text-ink tabular-nums">{countdown(secondsLeft)}</span> due to
              inactivity.
            </p>
            <div className="mt-5 flex gap-2">
              <button onClick={() => void staySignedIn()} className="btn-primary flex-1 justify-center">
                Stay signed in
              </button>
              <button onClick={() => void logoutNow()} className="btn flex-1 justify-center">
                Log out now
              </button>
            </div>
          </div>
        </dialog>
      )}
    </div>
  );
}

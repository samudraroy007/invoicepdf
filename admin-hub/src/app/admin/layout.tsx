"use client";

import { useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { clearAdminActivityClock, useInactivityLogout } from "@/hooks/useInactivityLogout";

const navItems = [
  { href: "/admin/dashboard", label: "Dashboard" },
  { href: "/admin/customers", label: "Customers" },
  { href: "/admin/subscriptions", label: "Subscriptions" },
  { href: "/admin/jobs", label: "Failed jobs" },
  { href: "/admin/admins", label: "Admin users" },
  { href: "/admin/audit-log", label: "Audit log" },
];

export default function AdminLayout({ children }: { children: React.ReactNode }) {
  const pathname = usePathname() ?? "";
  // Login and 2FA bring their own full-page layout, without the sidebar or inactivity tracking.
  if (pathname === "/admin/login" || pathname === "/admin/mfa") return <>{children}</>;
  return <AdminShell pathname={pathname}>{children}</AdminShell>;
}

const countdown = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

function AdminShell({ children, pathname }: { children: React.ReactNode; pathname: string }) {
  const { showWarning, secondsLeft, staySignedIn, logoutNow } = useInactivityLogout();
  const [open, setOpen] = useState(false);

  const logout = async () => {
    clearAdminActivityClock();
    await fetch("/api/admin/logout", { method: "POST" });
    window.location.href = "/admin/login";
  };

  return (
    <div className="min-h-screen">
      {open && <div className="fixed inset-0 bg-black/40 z-40 lg:hidden" onClick={() => setOpen(false)} aria-hidden="true" />}

      <aside
        className={`fixed inset-y-0 left-0 z-50 w-60 bg-panel border-r border-line flex flex-col transition-transform lg:translate-x-0 ${
          open ? "translate-x-0" : "-translate-x-full"
        }`}
      >
        <div className="p-5">
          <p className="text-lg font-semibold leading-none">InvoicePDF</p>
          <p className="text-xs text-muted mt-1">Admin hub</p>
        </div>
        <nav className="flex-1 px-3 overflow-y-auto" aria-label="Admin navigation">
          <ul className="space-y-1">
            {navItems.map((item) => {
              const active = pathname === item.href || pathname.startsWith(item.href + "/");
              return (
                <li key={item.href}>
                  <Link
                    href={item.href}
                    onClick={() => setOpen(false)}
                    aria-current={active ? "page" : undefined}
                    className={`block px-3 py-2 rounded-lg text-sm font-medium ${
                      active ? "bg-violet-soft text-violet" : "text-muted hover:bg-side hover:text-ink"
                    }`}
                  >
                    {item.label}
                  </Link>
                </li>
              );
            })}
          </ul>
        </nav>
        <div className="p-3 border-t border-line">
          <button onClick={logout} className="w-full text-left px-3 py-2 rounded-lg text-sm font-medium text-muted hover:bg-side hover:text-ink">
            Log out
          </button>
        </div>
      </aside>

      <div className="lg:ml-60">
        <header className="lg:hidden bg-panel border-b border-line px-4 py-3 flex items-center justify-between">
          <button onClick={() => setOpen(true)} className="btn" aria-label="Open navigation" aria-expanded={open}>
            Menu
          </button>
          <p className="font-semibold">InvoicePDF Admin</p>
          <button onClick={logout} className="btn">
            Log out
          </button>
        </header>
        <main className="p-6 lg:p-10 max-w-7xl">{children}</main>
      </div>

      {showWarning && (
        <div
          className="fixed inset-0 z-[100] flex items-center justify-center bg-black/40 p-4"
          role="alertdialog"
          aria-modal="true"
          aria-labelledby="idle-title"
          aria-describedby="idle-desc"
        >
          <div className="card w-full max-w-sm p-6 shadow-lg">
            <h2 id="idle-title" className="text-lg font-semibold">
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
        </div>
      )}
    </div>
  );
}

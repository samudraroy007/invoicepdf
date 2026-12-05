"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { CloudUpload, CreditCard, FileSpreadsheet, FileText, Landmark, LayoutGrid, LogOut, Settings, Sheet } from "lucide-react";
import { logOut } from "@/app/(auth)/actions";
import { Logo } from "./ui";

const NAV = [
  { href: "/app", label: "Overview", short: "Overview", icon: LayoutGrid },
  { href: "/app/upload", label: "Upload invoices", short: "Upload", icon: CloudUpload },
  { href: "/app/documents", label: "Documents", short: "Documents", icon: FileText },
  { href: "/app/exports", label: "Exports", short: "Exports", icon: FileSpreadsheet },
  { href: "/app/statements", label: "Bank statements", short: "Statements", icon: Landmark },
  { href: "/app/cleaner", label: "Spreadsheet Cleaner", short: "Cleaner", icon: Sheet },
  { href: "/app/billing", label: "Plan and billing", short: "Billing", icon: CreditCard, mobile: false }, // reached from Settings on phones
  { href: "/app/settings", label: "Settings", short: "Settings", icon: Settings },
];

export function Sidebar({ account }: { account: { email: string; name: string } | null }) {
  const path = usePathname();
  const active = (href: string) => (href === "/app" ? path === "/app" : path.startsWith(href));
  return (
    <>
      <aside className="hidden w-60 shrink-0 flex-col border-r border-line bg-side p-4 md:flex">
        <div className="mb-6 border-b border-line pb-4">
          <Logo href="/app" sub="Invoice workspace" />
        </div>
        <nav className="flex flex-col gap-0.5" aria-label="Main">
          {NAV.map(({ href, label, icon: Icon }) => (
            <Link
              key={href}
              href={href}
              aria-current={active(href) ? "page" : undefined}
              className={`flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm transition ${active(href) ? "bg-panel font-medium text-ink shadow-sm ring-1 ring-line" : "text-muted hover:bg-panel/60 hover:text-ink"}`}
            >
              <Icon className="size-4" aria-hidden /> {label}
            </Link>
          ))}
        </nav>
        {account && (
          <div className="mt-auto flex items-center gap-2 border-t border-line pt-4">
            <span className="min-w-0 flex-1 text-sm leading-tight">
              {account.name && <span className="block truncate font-medium">{account.name}</span>}
              <span className="block truncate text-xs text-muted">{account.email}</span>
            </span>
            <form action={logOut}>
              <button className="grid size-8 place-items-center rounded-lg text-muted hover:bg-panel hover:text-ink" aria-label="Log out" title="Log out"><LogOut className="size-4" aria-hidden /></button>
            </form>
          </div>
        )}
        <p className={`${account ? "mt-4" : "mt-auto"} rounded-lg border border-line bg-panel p-3 text-xs leading-relaxed text-muted`}>
          Extraction is never 100% accurate. Flagged fields are highlighted for review before export.
        </p>
      </aside>
      <nav className="fixed inset-x-0 bottom-0 z-10 flex border-t border-line bg-panel md:hidden" aria-label="Main">
        {NAV.filter((n) => n.mobile !== false).map(({ href, short, icon: Icon }) => (
          <Link key={href} href={href} aria-current={active(href) ? "page" : undefined} className={`flex flex-1 flex-col items-center gap-0.5 py-2 text-[11px] ${active(href) ? "text-violet" : "text-muted"}`}>
            <Icon className="size-5" aria-hidden /> {short}
          </Link>
        ))}
      </nav>
    </>
  );
}

"use client";
import Link, { useLinkStatus } from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useRef } from "react";
import { CloudUpload, CreditCard, FileSpreadsheet, FileText, Landmark, LayoutGrid, LoaderCircle, LogOut, Settings, Sheet, type LucideIcon } from "lucide-react";
import { logOut } from "@/app/(auth)/actions";
import { LeaveForm } from "./leave";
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

/** The link's icon, or a spinner from the click until the page starts to show. */
function NavIcon({ icon: Icon, className }: { icon: LucideIcon; className: string }) {
  const { pending } = useLinkStatus();
  return pending ? <LoaderCircle className={`${className} animate-spin text-accent`} aria-hidden /> : <Icon className={className} aria-hidden />;
}

const FRESH_MS = 30_000;

/** The menu's pages are loaded before they are clicked (prefetch), so a click shows them at once. This keeps them current:
 * after a click or on coming back to the tab, anything older than 30 seconds is fetched again behind the page shown.
 * Next.js drops prefetched pages after 5 minutes, so an open, visible tab renews them before that. */
function useFreshPages(path: string) {
  const router = useRouter();
  const last = useRef(0);
  useEffect(() => {
    const renew = () => {
      if (document.hidden || Date.now() - last.current < FRESH_MS) return;
      last.current = Date.now();
      router.refresh();
    };
    if (last.current) renew();
    else last.current = Date.now(); // first load: everything is new
    document.addEventListener("visibilitychange", renew);
    const timer = setInterval(renew, 4 * 60_000);
    return () => { document.removeEventListener("visibilitychange", renew); clearInterval(timer); };
  }, [path, router]);
}

export function Sidebar({ account }: { account: { email: string; name: string } | null }) {
  const path = usePathname();
  useFreshPages(path);
  const active = (href: string) => (href === "/app" ? path === "/app" : path.startsWith(href));
  return (
    <>
      <aside className="hidden w-60 shrink-0 flex-col overflow-y-auto rounded-2xl bg-panel p-4 md:sticky md:top-2 md:flex md:h-[calc(100vh-16px)]">
        <div className="mb-6 border-b border-line pb-4">
          <Logo href="/app" sub="Invoice workspace" />
        </div>
        <nav className="flex flex-col gap-0.5" aria-label="Main">
          {NAV.map(({ href, label, icon: Icon }) => (
            <Link
              key={href}
              href={href}
              prefetch
              aria-current={active(href) ? "page" : undefined}
              className={`flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm transition ${active(href) ? "bg-side font-medium text-ink" : "text-muted hover:bg-side/60 hover:text-ink"}`}
            >
              <NavIcon icon={Icon} className="size-4" /> {label}
            </Link>
          ))}
        </nav>
        {account && (
          <div className="mt-auto flex items-center gap-2 border-t border-line pt-4">
            <span className="min-w-0 flex-1 text-sm leading-tight">
              {account.name && <span className="block truncate font-medium">{account.name}</span>}
              <span className="block truncate text-xs text-muted">{account.email}</span>
            </span>
            <LeaveForm action={logOut}>
              <button className="grid size-8 place-items-center rounded-lg text-muted hover:bg-side hover:text-ink" aria-label="Log out" title="Log out"><LogOut className="size-4" aria-hidden /></button>
            </LeaveForm>
          </div>
        )}
        <p className={`${account ? "mt-4" : "mt-auto"} rounded-xl bg-side p-3 text-xs leading-relaxed text-muted`}>
          Extraction is never 100% accurate. Flagged fields are highlighted for review before export.
        </p>
      </aside>
      <nav className="fixed inset-x-0 bottom-0 z-10 flex border-t border-line bg-panel md:hidden" aria-label="Main">
        {NAV.filter((n) => n.mobile !== false).map(({ href, short, icon: Icon }) => (
          <Link key={href} href={href} prefetch aria-current={active(href) ? "page" : undefined} className={`flex flex-1 flex-col items-center gap-0.5 py-2 text-[11px] ${active(href) ? "text-ink" : "text-muted"}`}>
            <NavIcon icon={Icon} className="size-5" /> {short}
          </Link>
        ))}
      </nav>
    </>
  );
}

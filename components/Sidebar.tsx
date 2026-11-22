"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { CloudUpload, FileSpreadsheet, FileText, LayoutGrid } from "lucide-react";

const NAV = [
  { href: "/", label: "Upload", icon: CloudUpload },
  { href: "/dashboard", label: "Dashboard", icon: LayoutGrid },
  { href: "/documents", label: "Documents", icon: FileText },
  { href: "/exports", label: "Exports", icon: FileSpreadsheet },
];

function Logo() {
  return (
    <div className="grid size-7 grid-cols-2 gap-0.5" aria-hidden>
      <span className="rounded-sm bg-ink" /><span className="rounded-sm bg-violet" />
      <span className="rounded-sm bg-cyan" /><span className="rounded-sm bg-ink" />
    </div>
  );
}

export function Sidebar() {
  const path = usePathname();
  const active = (href: string) => (href === "/" ? path === "/" : path.startsWith(href));
  return (
    <>
      <aside className="hidden w-56 shrink-0 flex-col border-r border-line bg-side p-4 md:flex">
        <Link href="/" className="mb-6 flex items-center gap-2.5 border-b border-line pb-4">
          <Logo />
          <div className="leading-tight">
            <div className="font-semibold">InvoicePDF</div>
            <div className="text-xs text-muted">for bookkeepers</div>
          </div>
        </Link>
        <nav className="flex flex-col gap-1" aria-label="Main">
          {NAV.map(({ href, label, icon: Icon }) => (
            <Link
              key={href}
              href={href}
              aria-current={active(href) ? "page" : undefined}
              className={`flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm transition ${active(href) ? "bg-panel font-medium text-ink shadow-sm" : "text-muted hover:text-ink"}`}
            >
              <Icon className="size-4" /> {label}
            </Link>
          ))}
        </nav>
        <p className="mt-auto rounded-lg bg-panel p-3 text-xs leading-relaxed text-muted shadow-sm">
          Extraction is never 100% accurate. Flagged fields are highlighted for review before export.
        </p>
      </aside>
      {/* mobile nav */}
      <nav className="fixed inset-x-0 bottom-0 z-10 flex border-t border-line bg-panel md:hidden" aria-label="Main">
        {NAV.map(({ href, label, icon: Icon }) => (
          <Link key={href} href={href} className={`flex flex-1 flex-col items-center gap-0.5 py-2 text-xs ${active(href) ? "text-violet" : "text-muted"}`}>
            <Icon className="size-5" /> {label}
          </Link>
        ))}
      </nav>
    </>
  );
}

import Link from "next/link";
import { Menu } from "lucide-react";
import { BRAND } from "@/lib/brand";
import { BrandMark, Logo } from "../ui";
import { ThemeToggle } from "../ThemeToggle";
import { MobileMenu } from "./MobileMenu";

const LINKS = [
  { href: "/#features", label: "Features" },
  { href: "/#how-it-works", label: "How it works" },
  { href: "/pricing", label: "Pricing" },
  { href: "/#faq", label: "FAQ" },
];

export function SiteNav() {
  return (
    <header className="sticky top-0 z-20 border-b border-line bg-canvas/90 backdrop-blur">
      <div className="mx-auto flex h-16 max-w-6xl items-center gap-8 px-4 sm:px-6">
        <Logo />
        <nav className="hidden items-center gap-6 text-sm text-muted md:flex" aria-label="Primary">
          {LINKS.map((l) => <Link key={l.href} href={l.href} className="hover:text-ink">{l.label}</Link>)}
        </nav>
        <ThemeToggle className="ml-auto" />
        <div className="-ml-6 hidden items-center gap-2 md:flex">
          <Link href="/login" className="rounded-full px-3 py-1.5 text-sm font-medium text-ink hover:bg-panel">Log in</Link>
          <Link href="/signup" className="btn-primary">Get started</Link>
        </div>
        {/* details/summary: works without JavaScript */}
        <MobileMenu summary={
          <summary className="grid size-9 cursor-pointer list-none place-items-center rounded-lg border border-line [&::-webkit-details-marker]:hidden" aria-label="Menu">
            <Menu className="size-5" aria-hidden />
          </summary>
        }>
          <div className="absolute right-0 mt-2 w-56 rounded-xl border border-line bg-panel p-2 shadow-lg">
            {LINKS.map((l) => <Link key={l.href} href={l.href} className="block rounded-lg px-3 py-2 text-sm hover:bg-side">{l.label}</Link>)}
            <div className="mt-2 grid gap-2 border-t border-line pt-2">
              <Link href="/login" className="btn justify-center">Log in</Link>
              <Link href="/signup" className="btn-primary justify-center">Get started</Link>
            </div>
          </div>
        </MobileMenu>
      </div>
    </header>
  );
}

export function SiteFooter() {
  const cols = [
    { title: "Product", links: [["Features", "/#features"], ["How it works", "/#how-it-works"], ["Pricing", "/pricing"], ["FAQ", "/#faq"]] },
    { title: "Account", links: [["Log in", "/login"], ["Get started", "/signup"], ["Open the app", "/app"]] },
    { title: "Company", links: [["Contact", "/contact"], ["Privacy policy", "/privacy"], ["Terms of service", "/terms"], ["Refund and cancellation", "/refund"], ["Data processing addendum", "/dpa"], ["Accessibility", "/accessibility"]] },
  ];
  return (
    <footer className="border-t border-line">
      <div className="mx-auto grid max-w-6xl gap-10 px-4 py-12 sm:px-6 md:grid-cols-[1.5fr_repeat(3,1fr)]">
        <div className="space-y-3">
          <div className="flex items-center gap-2.5 font-semibold"><BrandMark /> {BRAND.name}</div>
          <p className="max-w-xs text-sm text-muted">{BRAND.description}</p>
        </div>
        {cols.map((c) => (
          <div key={c.title}>
            <h3 className="text-sm font-semibold">{c.title}</h3>
            <ul className="mt-3 space-y-2 text-sm text-muted">
              {c.links.map(([label, href]) => <li key={label}><Link href={href} className="hover:text-ink">{label}</Link></li>)}
            </ul>
          </div>
        ))}
      </div>
      <div className="border-t border-line">
        <p className="mx-auto max-w-6xl px-4 py-5 text-xs text-muted sm:px-6">© {new Date().getFullYear()} {BRAND.legal.entity} · {BRAND.legal.address} · <a href={`mailto:${BRAND.supportEmail}`} className="hover:text-ink">{BRAND.supportEmail}</a></p>
      </div>
    </footer>
  );
}

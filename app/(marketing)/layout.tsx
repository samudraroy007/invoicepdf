import { SiteFooter, SiteNav } from "@/components/marketing/SiteChrome";

export default function MarketingLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-screen flex-col">
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-30 focus:rounded-lg focus:bg-panel focus:px-3 focus:py-2">Skip to content</a>
      <SiteNav />
      <main id="main" className="flex-1">{children}</main>
      <SiteFooter />
    </div>
  );
}

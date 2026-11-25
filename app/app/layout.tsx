import type { Metadata } from "next";
import { BRAND } from "@/lib/brand";
import { Search, Sparkles, TextSearch } from "lucide-react";
import { Sidebar } from "@/components/Sidebar";
import { activeExtractor } from "@/lib/extract";

// Private workspace: keep it out of search results.
export const metadata: Metadata = { title: { default: `Dashboard · ${BRAND.name}`, template: `%s · ${BRAND.name}` }, robots: { index: false, follow: false } };

export default function AppLayout({ children }: LayoutProps<"/app">) {
  const extractor = activeExtractor();
  const ai = extractor !== "heuristic";
  return (
    <div className="min-h-screen bg-canvas md:p-4">
      <div className="mx-auto flex min-h-screen max-w-[1440px] overflow-clip bg-panel md:min-h-[calc(100vh-32px)] md:rounded-2xl md:border md:border-line md:shadow-sm">
        <Sidebar />
        <div className="flex min-w-0 flex-1 flex-col">
          <header className="flex items-center gap-3 border-b border-line px-4 py-3 md:px-6">
            <form action="/app/documents" className="relative w-full max-w-sm" role="search">
              <Search className="absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted" aria-hidden />
              <input name="q" placeholder="Search supplier, invoice #, file…" aria-label="Search documents" className="input rounded-xl bg-side pl-9" />
            </form>
            <span
              title={ai ? `Extraction by ${extractor === "claude" ? "Claude" : "Gemini (testing)"}: reads digital and scanned PDFs` : "No AI key set: regex extraction from the PDF text layer only"}
              className={`ml-auto inline-flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium ${ai ? "bg-violet-soft text-violet" : "bg-orange-soft text-orange"}`}
            >
              {ai ? <Sparkles className="size-3.5" aria-hidden /> : <TextSearch className="size-3.5" aria-hidden />}
              {extractor === "gemini" ? "AI extraction (Gemini)" : ai ? "AI extraction" : "Heuristic mode"}
            </span>
          </header>
          <main className="flex-1 px-4 pt-6 pb-24 md:px-8 md:pb-8">{children}</main>
        </div>
      </div>
    </div>
  );
}

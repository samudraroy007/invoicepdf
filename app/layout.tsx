import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import { Search, Sparkles, TextSearch } from "lucide-react";
import { Sidebar } from "@/components/Sidebar";
import { activeExtractor } from "@/lib/extract";
import "./globals.css";

const geistSans = Geist({ variable: "--font-geist-sans", subsets: ["latin"] });
const geistMono = Geist_Mono({ variable: "--font-geist-mono", subsets: ["latin"] });

export const metadata: Metadata = {
  title: "InvoicePDF: supplier invoices to Excel",
  description: "Turn supplier invoice PDFs into clean, reviewed Excel workbooks for bookkeeping.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  const ai = activeExtractor() === "claude";
  return (
    <html lang="en" className={`${geistSans.variable} ${geistMono.variable} antialiased`}>
      <body className="min-h-screen p-0 font-sans md:p-5">
        <div className="mx-auto flex min-h-screen max-w-[1440px] overflow-hidden bg-panel shadow-sm md:min-h-[calc(100vh-40px)] md:rounded-2xl md:border md:border-line">
          <Sidebar />
          <div className="flex min-w-0 flex-1 flex-col">
            <header className="flex items-center gap-3 border-b border-line px-4 py-3 md:px-6">
              <form action="/documents" className="relative w-full max-w-sm">
                <Search className="absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted" aria-hidden />
                <input name="q" placeholder="Search supplier, invoice #, file…" aria-label="Search documents" className="input rounded-xl bg-side pl-9" />
              </form>
              <span
                title={ai ? "Extraction by Claude (reads digital and scanned PDFs)" : "No ANTHROPIC_API_KEY set: regex extraction from the PDF text layer only"}
                className={`ml-auto inline-flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium ${ai ? "bg-violet-soft text-violet" : "bg-orange-soft text-orange"}`}
              >
                {ai ? <Sparkles className="size-3.5" /> : <TextSearch className="size-3.5" />}
                {ai ? "AI extraction" : "Heuristic mode"}
              </span>
            </header>
            <main className="flex-1 px-4 pt-6 pb-24 md:px-6 md:pb-6">{children}</main>
          </div>
        </div>
      </body>
    </html>
  );
}

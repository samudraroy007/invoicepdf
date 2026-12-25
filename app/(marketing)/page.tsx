import Link from "next/link";
import {
  AlertTriangle, ArrowRight, Briefcase, Building2, Calculator, Check, ChevronDown, CloudUpload, FileSpreadsheet,
  History, Layers, ListChecks, ScanSearch, SearchCheck, Table2, X,
} from "lucide-react";
import { Example } from "@/components/marketing/Example";
import { ProductPreview } from "@/components/marketing/ProductPreview";
import { BRAND } from "@/lib/brand";
import { MAX_MB, MAX_PAGES } from "@/lib/extract";
import { CancelAnytime, PlanCards, RegionNote } from "@/components/Pricing";
import { getDisplayPricing } from "@/lib/display-pricing";

function SectionHeading({ eyebrow, title, text }: { eyebrow: string; title: string; text?: string }) {
  return (
    <div className="mx-auto max-w-2xl text-center">
      <p className="text-sm font-medium text-violet">{eyebrow}</p>
      <h2 className="mt-2 text-3xl font-semibold tracking-tight text-balance sm:text-4xl">{title}</h2>
      {text && <p className="mt-4 text-base leading-relaxed text-muted text-pretty">{text}</p>}
    </div>
  );
}

const STEPS = [
  { icon: CloudUpload, title: "Upload invoices", text: "Drag in one PDF or a whole month's batch. Each file is checked before processing." },
  { icon: ScanSearch, title: "Extract the data", text: "Supplier, dates, totals, tax and every line item are pulled into a structured record." },
  { icon: SearchCheck, title: "Review flagged fields", text: "Totals that don't add up, missing fields and possible duplicates are highlighted next to the PDF." },
  { icon: FileSpreadsheet, title: "Download Excel or CSV", text: "Export a workbook with summary, line-item and issues sheets, or a flat CSV for imports." },
];

const FEATURES = [
  { icon: Layers, title: "Batch processing", text: "Upload dozens of invoices at once and keep working while they are processed in the background." },
  { icon: Table2, title: "Invoice data extraction", text: "Supplier and customer details, invoice and due dates, PO number, currency, subtotal, tax and totals." },
  { icon: ListChecks, title: "Line-item extraction", text: "Description, SKU, quantity, unit, unit price, tax and line total for each row, with its source page." },
  { icon: AlertTriangle, title: "Validation and error flags", text: "Arithmetic checks, missing required fields, invalid dates and possible duplicate invoices are flagged, never silently changed." },
  { icon: FileSpreadsheet, title: "Excel and CSV exports", text: "Typed cells for dates and amounts in Excel. A formula-safe CSV for your accounting software." },
  { icon: History, title: "Processing history", text: "Re-download, correct or reprocess any document while it is stored. How long it is kept depends on your plan." },
];

const AUDIENCES = [
  { icon: Calculator, title: "Accountants and bookkeepers", text: "Turn the stack of supplier invoices from each client into rows you can reconcile, without retyping them." },
  { icon: Building2, title: "Accounting firms", text: "Give your team one consistent way to capture invoice data across clients, with review built in." },
  { icon: Briefcase, title: "Accounts-payable teams", text: "Capture incoming supplier invoices quickly and catch mismatched totals before they reach approval." },
];

const FAQ = [
  { q: "What types of invoices are supported?", a: `Supplier invoices as PDFs, including multi-page invoices with line items, and JPG or PNG photos of bills (one photo per page). Each file can be up to ${MAX_MB} MB and ${MAX_PAGES} pages. Password-protected PDFs can't be read.` },
  { q: "Can I upload multiple invoices?", a: "Yes. Select or drag in many PDFs at once. Each file is validated and processed independently, so one bad file doesn't block the rest." },
  { q: "What information is extracted?", a: "Supplier and customer names, addresses and tax IDs, invoice number, invoice and due dates, PO number, payment terms, currency, subtotal, discount, tax, total, amount paid, amount due, and each line item with quantity, unit price, tax and line total." },
  { q: "Can I export to Excel?", a: "Yes. The Excel workbook has three sheets: Invoice Summary, Line Items and Extraction Issues. You can also export a flat CSV with one row per line item for accounting imports." },
  { q: "Are scanned PDFs supported?", a: "Yes, with AI extraction, which reads both digital and scanned PDFs. Scan quality affects results: each file is checked first, poor scans and handwriting are flagged before extraction, and fields the extractor marks as uncertain are highlighted for you to check." },
  { q: "How are uploaded documents handled?", a: "Uploaded PDFs are stored privately and used only to extract your invoice data. With AI extraction enabled, the PDF is sent to our AI provider for processing. You can delete a document and its PDF at any time." },
];

export default async function LandingPage() {
  const { pricing, label } = await getDisplayPricing();
  const jsonLd = { "@context": "https://schema.org", "@graph": [
    { "@type": "SoftwareApplication", name: BRAND.name, description: BRAND.description, applicationCategory: "BusinessApplication", operatingSystem: "Web" },
    { "@type": "FAQPage", mainEntity: FAQ.map((f) => ({ "@type": "Question", name: f.q, acceptedAnswer: { "@type": "Answer", text: f.a } })) },
  ] };
  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd).replace(/</g, "\\u003c") }} />
      {/* Hero */}
      <section className="relative overflow-hidden border-b border-line">
        <div className="absolute inset-x-0 top-0 -z-10 h-[520px] bg-[radial-gradient(ellipse_at_top,var(--color-violet-soft),transparent_65%)]" aria-hidden />
        <div className="mx-auto grid max-w-6xl items-center gap-12 px-4 pt-16 pb-20 sm:px-6 lg:grid-cols-[1fr_1.05fr] lg:pt-24 lg:pb-28">
          <div>
            <p className="inline-flex items-center gap-2 rounded-full border border-line bg-panel px-3 py-1 text-xs font-medium text-muted">
              <FileSpreadsheet className="size-3.5 text-violet" aria-hidden /> Invoice PDF to Excel and CSV
            </p>
            <h1 className="mt-5 text-4xl font-semibold tracking-tight text-balance sm:text-5xl lg:text-[3.4rem] lg:leading-[1.08]">
              Turn invoices into accounting-ready data.
            </h1>
            <p className="mt-5 max-w-xl text-lg leading-relaxed text-muted text-pretty">
              Process multiple invoices, extract financial details, review important values and export clean Excel or CSV files, without manual data entry.
            </p>
            <div className="mt-8 flex flex-wrap gap-3">
              <Link href="/app/upload" className="btn-primary px-4 py-2.5 text-base">Convert invoices <ArrowRight className="size-4" aria-hidden /></Link>
              <Link href="/#example" className="btn px-4 py-2.5 text-base">See an example</Link>
            </div>
            <p className="mt-4 text-sm text-muted">Batch upload · digital and scanned PDFs · review before export</p>
          </div>
          <ProductPreview />
        </div>
      </section>

      {/* Problem and solution */}
      <section className="mx-auto max-w-6xl px-4 py-20 sm:px-6 lg:py-24">
        <SectionHeading eyebrow="The problem" title="Invoice data entry is slow, repetitive and easy to get wrong." text="Every month, someone opens each supplier invoice and types its numbers into a spreadsheet, line by line. It eats hours, and one transposed digit can throw off a reconciliation." />
        <div className="mt-12 grid gap-4 md:grid-cols-2">
          <div className="card p-6">
            <h3 className="font-semibold">Without {BRAND.name}</h3>
            <ul className="mt-4 space-y-3 text-sm text-muted">
              {["Open every PDF and copy fields by hand", "Retype each line item, quantity and price", "Re-add totals to catch typing mistakes", "Reformat dates and amounts for import"].map((t) => (
                <li key={t} className="flex gap-2.5"><X className="mt-0.5 size-4 shrink-0 text-red" aria-hidden />{t}</li>
              ))}
            </ul>
          </div>
          <div className="card border-violet/30 p-6 ring-1 ring-violet/10">
            <h3 className="font-semibold">With {BRAND.name}</h3>
            <ul className="mt-4 space-y-3 text-sm">
              {["Upload a batch of PDFs in one go", "Header fields and line items are extracted for you", "Arithmetic and missing fields are checked automatically", "Export typed Excel cells or an import-ready CSV"].map((t) => (
                <li key={t} className="flex gap-2.5"><Check className="mt-0.5 size-4 shrink-0 text-green" aria-hidden />{t}</li>
              ))}
            </ul>
          </div>
        </div>
      </section>

      {/* How it works */}
      <section id="how-it-works" className="scroll-mt-20 border-y border-line bg-side">
        <div className="mx-auto max-w-6xl px-4 py-20 sm:px-6 lg:py-24">
          <SectionHeading eyebrow="How it works" title="From PDF to spreadsheet in four steps" />
          <ol className="mt-12 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {STEPS.map((s, k) => (
              <li key={s.title} className="card p-5">
                <div className="flex items-center gap-3">
                  <span className="grid size-9 place-items-center rounded-lg bg-violet-soft text-violet"><s.icon className="size-4.5" aria-hidden /></span>
                  <span className="text-xs font-medium text-muted">Step {k + 1}</span>
                </div>
                <h3 className="mt-4 font-semibold">{s.title}</h3>
                <p className="mt-1.5 text-sm leading-relaxed text-muted">{s.text}</p>
              </li>
            ))}
          </ol>
        </div>
      </section>

      {/* Example */}
      <section id="example" className="mx-auto max-w-6xl scroll-mt-20 border-b border-line px-4 py-20 sm:px-6 lg:py-24">
        <SectionHeading eyebrow="Example" title="See what you get, without signing up" text="This is a made-up bill and the data read from it. Fields to double-check are marked, then everything goes into one Excel file." />
        <div className="mt-12"><Example /></div>
      </section>

      {/* Features */}
      <section id="features" className="mx-auto max-w-6xl scroll-mt-20 px-4 py-20 sm:px-6 lg:py-24">
        <SectionHeading eyebrow="Features" title="Built for the way bookkeepers actually work" text="Extraction is never perfect, so review is part of the product: nothing is exported without you seeing what was flagged." />
        <div className="mt-12 grid gap-x-8 gap-y-10 sm:grid-cols-2 lg:grid-cols-3">
          {FEATURES.map((f) => (
            <div key={f.title}>
              <f.icon className="size-5 text-violet" aria-hidden />
              <h3 className="mt-3 font-semibold">{f.title}</h3>
              <p className="mt-1.5 text-sm leading-relaxed text-muted">{f.text}</p>
            </div>
          ))}
        </div>
      </section>

      {/* Who it's for */}
      <section className="border-y border-line bg-side">
        <div className="mx-auto max-w-6xl px-4 py-20 sm:px-6 lg:py-24">
          <SectionHeading eyebrow="Who it's for" title="For teams processing 50 to 500 invoices a month" />
          <div className="mt-12 grid gap-4 md:grid-cols-3">
            {AUDIENCES.map((a) => (
              <div key={a.title} className="card p-6">
                <a.icon className="size-5 text-violet" aria-hidden />
                <h3 className="mt-4 font-semibold">{a.title}</h3>
                <p className="mt-1.5 text-sm leading-relaxed text-muted">{a.text}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* Pricing */}
      <section id="pricing" className="mx-auto max-w-6xl scroll-mt-20 px-4 py-20 sm:px-6 lg:py-24">
        <SectionHeading eyebrow="Pricing" title="Simple plans" text="Every plan reads, checks and exports your invoices. Bigger plans add more pages and extras like client folders and accounting software exports." />
        <div className="mx-auto mt-8 max-w-3xl"><CancelAnytime /></div>
        <div className="mt-10 space-y-3">
          <RegionNote label={label} />
          <PlanCards pricing={pricing} />
        </div>
        <p className="mt-8 text-center"><Link href="/pricing" className="btn">Compare plans and pricing FAQs <ArrowRight className="size-4" aria-hidden /></Link></p>
      </section>

      {/* FAQ */}
      <section id="faq" className="scroll-mt-20 border-t border-line bg-side">
        <div className="mx-auto max-w-3xl px-4 py-20 sm:px-6 lg:py-24">
          <SectionHeading eyebrow="FAQ" title="Frequently asked questions" />
          <div className="mt-10 divide-y divide-line rounded-xl border border-line bg-panel">
            {FAQ.map((f) => (
              <details key={f.q} className="group px-5">
                <summary className="flex cursor-pointer list-none items-center gap-4 py-4 font-medium [&::-webkit-details-marker]:hidden">
                  {f.q}
                  <ChevronDown className="ml-auto size-4 shrink-0 text-muted transition group-open:rotate-180" aria-hidden />
                </summary>
                <p className="pb-5 text-sm leading-relaxed text-muted">{f.a}</p>
              </details>
            ))}
          </div>
        </div>
      </section>

      {/* Closing CTA */}
      <section className="mx-auto max-w-6xl px-4 py-20 sm:px-6">
        <div className="rounded-2xl bg-ink px-6 py-12 text-center text-white sm:px-12">
          <h2 className="text-3xl font-semibold tracking-tight text-balance">Stop retyping invoices.</h2>
          <p className="mx-auto mt-3 max-w-xl text-white/70">Upload a few supplier invoices and see the extracted data for yourself.</p>
          <Link href="/app/upload" className="mt-8 inline-flex items-center gap-1.5 rounded-lg bg-panel px-4 py-2.5 font-medium text-ink hover:bg-side">Convert invoices <ArrowRight className="size-4" aria-hidden /></Link>
        </div>
      </section>
    </>
  );
}

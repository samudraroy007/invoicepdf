# InvoicePDF

Supplier invoice PDFs → reviewed Excel workbooks, for bookkeepers.

Upload PDFs (bulk, drag and drop) → data is extracted in the background → flagged fields are highlighted for review → export to Excel (Invoice Summary, Line Items, Extraction Issues) or a flat CSV for accounting imports.

## Run it

```powershell
npm install
copy .env.example .env.local   # then set ANTHROPIC_API_KEY
npm run dev                    # http://localhost:3000
```

Try it with the synthetic invoice in `samples/sample-invoice.pdf` (regenerate with `npm run sample`).

## Extraction modes

The badge in the top bar shows which mode is active.

| Mode | When | What it handles |
|---|---|---|
| **AI extraction** | `ANTHROPIC_API_KEY` set | Claude (`claude-opus-5-5`) reads the PDF directly, both digital and scanned, with no separate OCR step. Output is schema-constrained and validated with Zod. Refusals fall back to another model on the server side. |
| **Heuristic mode** | no key, or `EXTRACTOR=heuristic` | Regex rules over the PDF text layer. No AI, digital PDFs only. Supplier/customer names are always flagged for review. |

Neither mode is 100% accurate. Every result goes through `lib/validate.ts`, which **flags** problems and never changes values: missing fields, low-confidence fields, subtotal + tax ≠ total, line items ≠ subtotal, qty × price ≠ line total, invalid or inconsistent dates, and duplicate supplier + invoice numbers. Missing values stay `null` and are never shown as 0.

## Layout

```
lib/schema.ts     invoice schema (Zod), shared types
lib/extract.ts    PDF checks (magic bytes, size, pages, encryption), Claude + heuristic extractors
lib/validate.ts   consistency checks
lib/pipeline.ts   background job: claim → extract → validate → save; friendly errors; concurrency 3
lib/export.ts     ExcelJS workbook + CSV (formula-injection safe)
lib/db.ts         JSON file store + private PDF folder (./data, git-ignored)
tests/            API route + pipeline tests; setup.mjs maps @/ and stubs next/server after()
supabase/         SQL migrations for the SaaS schema (prepared, not applied)
docs/             architecture.md: plan for auth, migration, queue, security, Razorpay
app/api/...       upload / list / delete, edit / review / reprocess, PDF stream, export
app/...           dashboard, documents, document review, exports
```

## Tests

```powershell
npm test        # core logic + every API route + background pipeline (temp data dir, heuristic mode, no API calls)
npm run build
npm run backup  # verified copy of data/ into backups/ (git-ignored)
```

## Not built yet

This is the core workflow only. Before taking paying customers you still need:

- **Accounts and auth.** There is no login. Anyone who can reach the server sees every document. Run it locally or behind your own auth.
- **Storage.** It uses a JSON file and a local folder, which works for a single server process. Move to Postgres and private object storage before multi-instance hosting. Background jobs run in-process via Next.js `after()`. A restart interrupts them, and they show up as "Failed: interrupted" with a Reprocess button.
- **Billing.** Regional pricing (`/pricing`, config in `lib/pricing.ts`) and the plan page (`/app/billing`) are display only. Razorpay subscriptions, payments and quota enforcement are not built (design in `docs/architecture.md`).
- **Other missing pieces:** landing page, emails, admin panel, analytics, rate limiting, automatic file expiry.

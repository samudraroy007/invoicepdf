"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, ArrowLeft, ArrowRight, CheckCircle2, CloudUpload, Download, FileSpreadsheet, Info, LoaderCircle, RotateCcw, Sheet as SheetIcon, Undo2 } from "lucide-react";
import { ConfirmDialog } from "./ConfirmDialog";
import { EmptyState, PageHeader, StatCard } from "./ui";
import type { Category, Finding, Severity } from "@/lib/cleaner/analyze";
import { applyActions, freezeOriginal, sheetTable, type Action, type Row, type Workbook } from "@/lib/cleaner/model";
import { categoryLabel, resolution, severityLabel, type Resolution } from "@/lib/cleaner/report";
import { cellKey, cleanedCsv, defaultPicks, fixAction, outName, reportCsv, type Picks } from "@/lib/cleaner/session";
import { fileSize } from "@/lib/format";
import { sanitizeFileName } from "@/lib/upload";

type Limits = { maxMb: number; maxRows: number; maxCols: number; maxSheets: number };
type Summary = { total: number; errors: number; warnings: number; info: number; duplicateRows: number; byCategory: Record<Category, number> };
type Loaded = { workbook: Workbook; findings: Finding[]; summary: Summary };
type Target = { sheet: string; row?: number; col?: number };

const PAGE = 50;
const CATEGORIES: Category[] = ["duplicates", "missing", "format", "invalid", "structure"];
const SEVERITIES: Severity[] = ["error", "warning", "info"];
const SEV_STYLE: Record<Severity, string> = { error: "bg-red-soft text-red", warning: "bg-orange-soft text-orange", info: "bg-violet-soft text-violet" };
const RES_STYLE: Record<Resolution, string> = { Open: "bg-side text-muted ring-1 ring-line", Fixed: "bg-green-soft text-green", Dismissed: "bg-side text-muted line-through" };
const letter = (i: number): string => (i >= 26 ? letter(Math.floor(i / 26) - 1) : "") + String.fromCharCode(65 + (i % 26));
const n = (x: number) => x.toLocaleString("en-US");

function save(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function Cleaner({ limits }: { limits: Limits }) {
  const [data, setData] = useState<Loaded | null>(null);
  const [actions, setActions] = useState<Action[]>([]);
  const [dismissed, setDismissed] = useState<Set<string>>(new Set());
  const [confirmReset, setConfirmReset] = useState(false);
  const dirty = actions.length > 0 || dismissed.size > 0;

  // Work lives only in this tab; leaving would lose it.
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    addEventListener("beforeunload", warn);
    return () => removeEventListener("beforeunload", warn);
  }, [dirty]);

  const reset = () => { setData(null); setActions([]); setDismissed(new Set()); setConfirmReset(false); };

  return (
    <div className="mx-auto max-w-[1200px] space-y-6">
      <PageHeader
        title="Spreadsheet Cleaner"
        description="Upload a CSV or Excel file, review the data-quality issues found, apply the fixes you choose and download a cleaned copy. Separate from invoice processing; your original file is never changed."
        actions={data && <button type="button" className="btn" onClick={() => (dirty ? setConfirmReset(true) : reset())}><CloudUpload className="size-4" aria-hidden /> Clean another file</button>}
      />
      {data
        ? <Workspace data={data} actions={actions} setActions={setActions} dismissed={dismissed} setDismissed={setDismissed} />
        : <Upload limits={limits} onLoaded={(d) => setData({ ...d, workbook: freezeOriginal(d.workbook) })} />}
      <ConfirmDialog open={confirmReset} title="Start over with another file?" confirmLabel="Discard changes" danger onConfirm={reset} onCancel={() => setConfirmReset(false)}>
        The fixes and dismissals you made to {data?.workbook.fileName} will be lost. Download the cleaned file first if you need it.
      </ConfirmDialog>
    </div>
  );
}

// ── Upload ───────────────────────────────────────────────────
function Upload({ limits, onLoaded }: { limits: Limits; onLoaded: (d: Loaded) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const [busy, setBusy] = useState<{ name: string; size: number } | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function pick(list: FileList | null) {
    const file = list?.[0];
    if (input.current) input.current.value = "";
    if (!file || busy) return;
    if (!/\.(csv|xlsx)$/i.test(file.name)) return setError(`"${file.name}" isn't a CSV or .xlsx file. Old .xls files need to be saved as .xlsx first.`);
    if (!file.size) return setError(`"${file.name}" is empty.`);
    if (file.size > limits.maxMb * 1024 * 1024) return setError(`"${file.name}" is ${fileSize(file.size)}. The limit is ${limits.maxMb} MB.`);
    setError(null);
    setBusy({ name: file.name, size: file.size });
    try {
      // Read here, not on the server: the file never leaves this computer. Loaded on demand, as ExcelJS is large.
      // shortcut: parses on the main thread, so a very large file freezes the page for a few seconds; use a worker if users notice.
      const [{ readSpreadsheet }, { analyzeWorkbook, summarize }] = await Promise.all([import("@/lib/cleaner/parse"), import("@/lib/cleaner/analyze")]);
      const result = await readSpreadsheet(new Uint8Array(await file.arrayBuffer()), sanitizeFileName(file.name));
      if ("error" in result) return setError(result.error);
      const findings = analyzeWorkbook(result.workbook);
      onLoaded({ workbook: result.workbook, findings, summary: summarize(findings) });
    } catch {
      setError("This file couldn't be read. Try again.");
    } finally {
      setBusy(null);
    }
  }

  const tips = [
    { title: "CSV or Excel (.xlsx)", text: `Up to ${limits.maxMb} MB, ${n(limits.maxRows)} rows, ${limits.maxCols} columns and ${limits.maxSheets} sheets. Macro-enabled and old .xls files aren't accepted.` },
    { title: "Checked, not changed", text: "Duplicates, missing values, formatting and invalid values are found by fixed rules. Nothing changes until you apply a fix." },
    { title: "Download when ready", text: "Get the cleaned data as Excel or CSV, plus an issue report listing every finding and what you did about it." },
  ];
  return (
    <div className="space-y-4">
      <label
        onDragOver={(e) => (e.preventDefault(), setOver(true))}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => (e.preventDefault(), setOver(false), pick(e.dataTransfer.files))}
        className={`flex flex-col items-center justify-center gap-3 rounded-xl border-2 border-dashed px-6 py-12 text-center transition focus-within:ring-2 focus-within:ring-violet/30 ${busy ? "cursor-wait" : "cursor-pointer"} ${over ? "border-violet bg-violet-soft" : "border-line bg-side hover:border-violet/50"}`}
      >
        <input ref={input} type="file" accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" className="sr-only" disabled={!!busy} onChange={(e) => pick(e.target.files)} />
        <span className="grid size-12 place-items-center rounded-full bg-panel text-violet shadow-sm">
          {busy ? <LoaderCircle className="size-5 animate-spin" aria-hidden /> : <FileSpreadsheet className="size-5" aria-hidden />}
        </span>
        {busy ? (
          <span role="status">
            <span className="block text-sm font-medium">Reading and checking {busy.name}…</span>
            <span className="mt-1 block text-xs text-muted">{fileSize(busy.size)} · large files can take a few seconds</span>
          </span>
        ) : (
          <span>
            <span className="block text-sm font-medium">Drop a spreadsheet here or click to choose a file</span>
            <span className="mt-1 block text-xs text-muted">CSV or .xlsx · one file at a time · up to {limits.maxMb} MB</span>
          </span>
        )}
      </label>
      {error && <p role="alert" className="flex items-start gap-2 rounded-lg bg-red-soft px-3 py-2 text-sm text-red"><AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden />{error}</p>}
      <div className="grid gap-3 sm:grid-cols-3">
        {tips.map((t) => (
          <div key={t.title} className="rounded-xl border border-line p-3">
            <div className="text-sm font-medium">{t.title}</div>
            <p className="text-xs leading-relaxed text-muted">{t.text}</p>
          </div>
        ))}
      </div>
    </div>
  );
}

// ── Workspace: summary, sheet picker, issues, preview, changes, downloads ──
function Workspace({ data, actions, setActions, dismissed, setDismissed }: {
  data: Loaded; actions: Action[]; setActions: (f: (a: Action[]) => Action[]) => void;
  dismissed: Set<string>; setDismissed: (f: (d: Set<string>) => Set<string>) => void;
}) {
  const { workbook: original, findings, summary } = data;
  const cleaned = useMemo(() => applyActions(original, actions), [original, actions]);
  const [sheet, setSheet] = useState(original.sheets[0].name);
  const [category, setCategory] = useState<Category | "">("");
  const [severity, setSeverity] = useState<Severity | "">("");
  const [target, setTarget] = useState<Target | null>(null);
  const previewRef = useRef<HTMLElement>(null);
  const nextId = useRef(0);

  const status = (f: Finding) => resolution(f, actions, dismissed);
  const counts = { Fixed: 0, Dismissed: 0, Open: 0 };
  findings.forEach((f) => counts[status(f)]++);
  const onSheet = findings.filter((f) => f.sheet === sheet);
  const shown = onSheet.filter((f) => (!category || f.category === category) && (!severity || f.severity === severity));
  const rowsOf = (wb: Workbook) => wb.sheets.reduce((t, s) => t + s.rows.length, 0);
  const colsOf = (wb: Workbook) => wb.sheets.reduce((t, s) => t + s.columns.length, 0);

  const apply = (a: Omit<Action, "id"> | null) => a && setActions((list) => [...list, { ...a, id: `a${++nextId.current}` } as Action]);
  const undo = (id: string) => setActions((list) => list.filter((a) => a.id !== id));
  const toggleDismiss = (id: string) => setDismissed((d) => { const x = new Set(d); if (!x.delete(id)) x.add(id); return x; });
  const goTo = (t: Target) => { setSheet(t.sheet); setTarget(t); previewRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }); };

  return (
    <>
      <section className="card p-4" aria-label="File">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <FileSpreadsheet className="size-5 shrink-0 text-violet" aria-hidden />
          <h2 className="min-w-0 truncate font-semibold">{original.fileName}</h2>
          <span className="text-sm text-muted">{original.format.toUpperCase()} · {fileSize(original.size)} · {original.sheets.length} sheet{original.sheets.length === 1 ? "" : "s"}</span>
          <span className="text-sm sm:ml-auto">
            <span className="text-green">{counts.Fixed} fixed</span> · <span className="text-muted">{counts.Dismissed} dismissed</span> · <span className={counts.Open ? "text-orange" : "text-green"}>{counts.Open} open</span>
          </span>
        </div>
        {original.notes.length > 0 && (
          <ul className="mt-3 space-y-1 border-t border-line pt-3">
            {original.notes.map((note) => <li key={note} className="flex items-start gap-1.5 text-xs text-muted"><Info className="mt-0.5 size-3.5 shrink-0" aria-hidden />{note}</li>)}
          </ul>
        )}
      </section>

      <section aria-label="Analysis summary" className="space-y-2">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
          <StatCard label="Rows" value={n(rowsOf(original))} hint={rowsOf(cleaned) !== rowsOf(original) ? `${n(rowsOf(cleaned))} after cleaning` : "data rows, excl. header"} />
          <StatCard label="Columns" value={n(colsOf(original))} hint={colsOf(cleaned) !== colsOf(original) ? `${n(colsOf(cleaned))} after cleaning` : original.sheets.length > 1 ? "across all sheets" : "in the sheet"} />
          <StatCard label="Findings" value={n(findings.length)} hint={`${n(summary.total)} affected cells or rows`} />
          <StatCard label="Errors" value={n(summary.errors)} hint="affected cells or rows" tone={summary.errors ? "text-red" : ""} />
          <StatCard label="Warnings" value={n(summary.warnings)} hint="affected cells or rows" tone={summary.warnings ? "text-orange" : ""} />
          <StatCard label="Information" value={n(summary.info)} hint="affected cells or rows" />
          <StatCard label="Duplicate rows" value={n(summary.duplicateRows)} hint="exact repeats beyond the first" />
          <StatCard label="Missing values" value={n(summary.byCategory.missing)} hint="empty cells" />
          <StatCard label="Formatting issues" value={n(summary.byCategory.format)} hint="cells or headers" />
          <StatCard label="Invalid values" value={n(summary.byCategory.invalid)} hint="invalid or suspicious" />
        </div>
      </section>

      {original.sheets.length > 1 && (
        <nav aria-label="Sheets" className="-mx-1 flex gap-1 overflow-x-auto px-1 pb-1">
          {original.sheets.map((s) => {
            const open = findings.filter((f) => f.sheet === s.name && status(f) === "Open").length;
            return (
              <button key={s.name} type="button" aria-current={s.name === sheet ? "true" : undefined} onClick={() => (setSheet(s.name), setTarget(null))}
                className={`flex shrink-0 items-center gap-2 rounded-lg px-3 py-2 text-sm ${s.name === sheet ? "bg-violet-soft font-medium text-violet ring-1 ring-violet/30" : "text-muted ring-1 ring-line hover:bg-side hover:text-ink"}`}>
                <SheetIcon className="size-4" aria-hidden /> {s.name}
                <span className="text-xs tabular-nums opacity-80">{n(s.rows.length)} row{s.rows.length === 1 ? "" : "s"}{open ? ` · ${open} open` : ""}</span>
              </button>
            );
          })}
        </nav>
      )}

      <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,440px)_minmax(0,1fr)]">
        <section className="card min-w-0" aria-label="Issues">
          <div className="flex flex-wrap items-center gap-2 border-b border-line p-4">
            <h2 className="font-semibold">Issues{original.sheets.length > 1 && <span className="font-normal text-muted"> in “{sheet}”</span>}</h2>
            <span className="text-sm text-muted">{shown.length} of {onSheet.length}</span>
            <div className="flex w-full gap-2">
              <select className="input" aria-label="Filter by category" value={category} onChange={(e) => setCategory(e.target.value as Category | "")}>
                <option value="">All categories</option>
                {CATEGORIES.map((c) => <option key={c} value={c}>{categoryLabel(c)} ({onSheet.filter((f) => f.category === c).length})</option>)}
              </select>
              <select className="input" aria-label="Filter by severity" value={severity} onChange={(e) => setSeverity(e.target.value as Severity | "")}>
                <option value="">All severities</option>
                {SEVERITIES.map((s) => <option key={s} value={s}>{severityLabel(s)} ({onSheet.filter((f) => f.severity === s).length})</option>)}
              </select>
            </div>
          </div>
          {onSheet.length === 0 ? (
            <EmptyState icon={CheckCircle2} title="No issues found">This sheet passed every check. You can still download it below.</EmptyState>
          ) : shown.length === 0 ? (
            <EmptyState icon={Info} title="No issues match these filters" action={<button type="button" className="btn" onClick={() => (setCategory(""), setSeverity(""))}>Clear filters</button>} />
          ) : (
            <ul className="divide-y divide-line">
              {shown.map((f) => (
                <FindingCard key={f.id} f={f} status={status(f)} action={actions.find((a) => a.findingId === f.id)}
                  colName={(i) => original.sheets.find((s) => s.name === f.sheet)?.columns.find((c) => c.idx === i)?.name.trim() || `Column ${letter(i)}`}
                  onApply={apply} onUndo={undo} onDismiss={() => toggleDismiss(f.id)} onGoTo={goTo} />
              ))}
            </ul>
          )}
        </section>

        <section ref={previewRef} className="card min-w-0 scroll-mt-4 xl:sticky xl:top-4" aria-label="Data preview">
          <Preview key={sheet} original={original} cleaned={cleaned} sheet={sheet} target={target?.sheet === sheet ? target : null} />
        </section>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <section className="card" aria-label="Applied changes">
          <div className="flex flex-wrap items-center gap-2 border-b border-line p-4">
            <h2 className="font-semibold">Applied changes</h2>
            <span className="text-sm text-muted">{actions.length}</span>
            {actions.length > 0 && <button type="button" className="btn ml-auto" onClick={() => undo(actions.at(-1)!.id)}><Undo2 className="size-4" aria-hidden /> Undo last</button>}
          </div>
          {actions.length === 0 ? (
            <p className="p-4 text-sm text-muted">No changes yet. The download matches the uploaded data until you apply a fix.</p>
          ) : (
            <ol className="max-h-80 divide-y divide-line overflow-y-auto">
              {actions.map((a, i) => (
                <li key={a.id} className="flex items-center gap-3 px-4 py-2.5 text-sm">
                  <span className="grid size-6 shrink-0 place-items-center rounded-full bg-green-soft text-xs font-semibold text-green">{i + 1}</span>
                  <span className="min-w-0 flex-1">
                    <span className="block">{a.label}</span>
                    <span className="block truncate text-xs text-muted">{a.sheet} · {findings.find((f) => f.id === a.findingId)?.title}</span>
                  </span>
                  <button type="button" className="btn shrink-0 px-2 py-1 text-xs" onClick={() => undo(a.id)}>Undo</button>
                </li>
              ))}
            </ol>
          )}
        </section>
        <Downloads original={original} cleaned={cleaned} sheet={sheet} findings={findings} actions={actions} dismissed={dismissed} />
      </div>
    </>
  );
}

// ── One finding ──────────────────────────────────────────────
const SHOW = 5;
const MORE = 100;

function FindingCard({ f, status, action, colName, onApply, onUndo, onDismiss, onGoTo }: {
  f: Finding; status: Resolution; action?: Action; colName: (idx: number) => string;
  onApply: (a: Omit<Action, "id"> | null) => void; onUndo: (id: string) => void; onDismiss: () => void; onGoTo: (t: Target) => void;
}) {
  const [picks, setPicks] = useState<Picks>(() => defaultPicks(f));
  const [limit, setLimit] = useState(SHOW);
  const open = status === "Open";
  const pending = fixAction(f, picks, "");
  const unit = f.cells.some((c) => c.row !== undefined) ? (f.cells.some((c) => c.col !== undefined && c.row !== undefined) ? "cell" : "row") : "column";
  const rowsPicked = new Set(picks.rows);
  const togglesRow = (row: number) => setPicks((p) => ({ ...p, rows: rowsPicked.has(row) ? p.rows!.filter((r) => r !== row) : [...(p.rows ?? []), row] }));

  const hint = f.choose === "rows"
    ? "Select the rows to remove. Nothing is removed until you confirm, and rows that look alike may be genuine separate entries."
    : f.choose === "cells"
      ? "Type a corrected value for any cell you want to change. Cells you leave as they are stay unchanged."
      : f.fix
        ? `Suggested fix: ${f.fix.label.toLowerCase()}. It's a suggestion, not a guarantee: check the affected rows and values below first. You can undo it.`
        : "No automatic fix. Use the row links to check these in the preview, then dismiss once reviewed.";

  return (
    <li className={`space-y-3 p-4 ${status === "Dismissed" ? "opacity-70" : ""}`}>
      <div className="flex flex-wrap items-center gap-1.5 text-xs">
        <span className={`rounded-full px-2 py-0.5 font-medium ${SEV_STYLE[f.severity]}`}>{severityLabel(f.severity)}</span>
        <span className="rounded-full bg-side px-2 py-0.5 text-muted ring-1 ring-line">{categoryLabel(f.category)}</span>
        <span className={`ml-auto rounded-full px-2 py-0.5 font-medium ${RES_STYLE[status]}`}>{status}</span>
      </div>
      <div>
        <h3 className="text-sm font-semibold">{f.title}</h3>
        <p className="mt-0.5 text-xs text-muted">{n(f.cells.length)} {unit}{f.cells.length === 1 ? "" : "s"} affected</p>
        <p className="mt-1.5 text-sm leading-relaxed text-pretty">{f.explanation}</p>
      </div>
      {open && <p className="flex items-start gap-1.5 rounded-lg bg-side px-2.5 py-2 text-xs leading-relaxed text-muted"><Info className="mt-0.5 size-3.5 shrink-0 text-violet" aria-hidden />{hint}</p>}
      {status === "Fixed" && action && <p className="flex items-start gap-1.5 rounded-lg bg-green-soft px-2.5 py-2 text-xs text-green"><CheckCircle2 className="mt-0.5 size-3.5 shrink-0" aria-hidden />Applied: {action.label}</p>}

      <ul className="divide-y divide-line rounded-lg border border-line text-sm">
        {f.cells.slice(0, limit).map((c, i) => {
          const k = cellKey(c.row, c.col);
          const where = [c.row !== undefined && `Row ${c.row}`, c.col !== undefined && colName(c.col)].filter(Boolean).join(" · ") || "Sheet";
          return (
            <li key={`${k}-${i}`} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-2.5 py-2">
              {f.choose === "rows" && c.row !== undefined && (
                <input type="checkbox" className="size-4 accent-violet" disabled={!open} checked={rowsPicked.has(c.row)} onChange={() => togglesRow(c.row!)} aria-label={`Remove row ${c.row}`} />
              )}
              {c.row !== undefined || c.col !== undefined ? (
                <button type="button" className="shrink-0 text-xs font-medium text-violet hover:underline" onClick={() => onGoTo({ sheet: f.sheet, row: c.row, col: c.col })}>{where}</button>
              ) : <span className="shrink-0 text-xs text-muted">{where}</span>}
              {c.group !== undefined && <span className="text-xs text-muted">Group {c.group}</span>}
              <span className="min-w-0 flex-1 basis-40">
                <code className="block truncate font-mono text-xs" title={c.value}>{c.value === "" ? <span className="text-muted italic">(empty)</span> : c.value}</code>
                {c.suggestion !== undefined && f.choose !== "cells" && <span className="block truncate text-xs text-green" title={c.suggestion}>→ {c.suggestion}</span>}
                {c.note && <span className="block text-xs text-muted">{c.note}</span>}
              </span>
              {f.choose === "cells" && c.row !== undefined && (
                <input className="input basis-full py-1 sm:basis-40" disabled={!open} aria-label={`New value for ${where}`} placeholder="New value"
                  value={picks.cells?.[k] ?? ""} onChange={(e) => setPicks((p) => ({ ...p, cells: { ...p.cells, [k]: e.target.value } }))} />
              )}
            </li>
          );
        })}
      </ul>
      {f.cells.length > limit && (
        <button type="button" className="text-xs font-medium text-violet hover:underline" onClick={() => setLimit((l) => l + MORE)}>
          Show {n(Math.min(MORE, f.cells.length - limit))} more of {n(f.cells.length - limit)} remaining
        </button>
      )}
      {f.choose === "cells" && open && f.cells.length > limit && <p className="text-xs text-muted">Only the cells shown can be edited here; expand the list to edit more.</p>}

      <div className="flex flex-wrap gap-2">
        {status === "Fixed" && action && <button type="button" className="btn" onClick={() => onUndo(action.id)}><Undo2 className="size-4" aria-hidden /> Undo</button>}
        {open && (f.fix || f.choose) && (
          <button type="button" className="btn-primary" disabled={!pending} onClick={() => onApply(pending)}>
            {f.choose === "rows" ? `Remove ${rowsPicked.size} selected row${rowsPicked.size === 1 ? "" : "s"}` : f.choose === "cells" ? `Apply ${pending?.kind === "setCells" ? pending.cells.length : 0} change${pending?.kind === "setCells" && pending.cells.length === 1 ? "" : "s"}` : f.fix!.label}
          </button>
        )}
        {open && <button type="button" className="btn" onClick={onDismiss}>Dismiss</button>}
        {status === "Dismissed" && <button type="button" className="btn" onClick={onDismiss}><RotateCcw className="size-4" aria-hidden /> Restore</button>}
      </div>
    </li>
  );
}

// ── Preview ──────────────────────────────────────────────────
function Preview({ original, cleaned, sheet, target }: { original: Workbook; cleaned: Workbook; sheet: string; target: Target | null }) {
  const [view, setView] = useState<"cleaned" | "original">("cleaned");
  const [start, setStart] = useState(0);
  const [seen, setSeen] = useState<Target | null>(null);
  const orig = original.sheets.find((s) => s.name === sheet)!;
  const clean = cleaned.sheets.find((s) => s.name === sheet)!;
  const byN = useMemo(() => new Map(orig.rows.map((r) => [r.n, r])), [orig]);

  // Jumping to a row: show the page holding it; a row removed by a fix is only in the original view.
  if (target !== seen) {
    setSeen(target);
    if (target?.row !== undefined) {
      const inClean = clean.rows.findIndex((r) => r.n === target.row);
      const v = inClean < 0 ? "original" : view;
      const idx = v === "cleaned" ? inClean : orig.rows.findIndex((r) => r.n === target.row);
      setView(v);
      setStart(Math.max(0, Math.floor(idx / PAGE) * PAGE));
    }
  }

  const s = view === "cleaned" ? clean : orig;
  const rows: readonly Row[] = s.rows.slice(start, start + PAGE);
  const end = Math.min(start + PAGE, s.rows.length);
  const changed = (r: Row, idx: number) => view === "cleaned" && (byN.get(r.n)?.cells[idx] ?? "") !== (r.cells[idx] ?? "");
  const renamed = (idx: number, name: string) => view === "cleaned" && orig.columns.find((c) => c.idx === idx)?.name !== name;

  return (
    <>
      <div className="flex flex-wrap items-center gap-2 border-b border-line p-4">
        <h2 className="font-semibold">Preview</h2>
        <span className="text-sm text-muted">{n(s.rows.length)} rows · {s.columns.length} columns</span>
        <div className="ml-auto flex rounded-lg p-0.5 ring-1 ring-line" role="group" aria-label="Which data to show">
          {(["cleaned", "original"] as const).map((v) => (
            <button key={v} type="button" aria-pressed={view === v} onClick={() => (setView(v), setStart(0))}
              className={`rounded-md px-2.5 py-1 text-xs font-medium ${view === v ? "bg-violet-soft text-violet" : "text-muted hover:text-ink"}`}>
              {v === "cleaned" ? "Cleaned" : "Original"}
            </button>
          ))}
        </div>
      </div>
      {view === "original" && <p className="border-b border-line bg-side px-4 py-2 text-xs text-muted">The uploaded data, read-only. Fixes never change it.</p>}
      {s.columns.length === 0 || s.rows.length === 0 ? (
        <EmptyState icon={SheetIcon} title={s.columns.length ? "No data rows" : "This sheet is empty"}>{view === "cleaned" && orig.rows.length ? "Every row was removed by the applied fixes." : "There is nothing to preview on this sheet."}</EmptyState>
      ) : (
        <div className="max-h-[70vh] overflow-auto" tabIndex={0} aria-label={`${sheet} data, rows ${start + 1} to ${end}`}>
          <table className="min-w-full text-xs">
            <thead className="sticky top-0 z-[1] bg-side text-left">
              <tr>
                <th className="sticky left-0 bg-side px-2 py-2 text-right font-medium text-muted" scope="col">Row</th>
                {s.columns.map((c) => (
                  <th key={c.idx} scope="col" className={`max-w-56 truncate px-3 py-2 font-medium whitespace-nowrap ${renamed(c.idx, c.name) ? "text-green" : ""} ${target?.col === c.idx ? "bg-violet-soft" : ""}`} title={c.name}>
                    <span className="mr-1 text-muted">{letter(c.idx)}</span>{c.name.trim() || <span className="text-muted italic">(no name)</span>}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.n} className={`border-t border-line ${target?.row === r.n ? "bg-violet-soft/60" : ""}`}>
                  <th scope="row" className="sticky left-0 bg-panel px-2 py-1.5 text-right font-normal text-muted tabular-nums">{r.n}</th>
                  {s.columns.map((c) => {
                    const hit = target?.row === r.n && target.col === c.idx;
                    return (
                      <td key={c.idx} title={r.cells[c.idx]}
                        className={`max-w-56 truncate px-3 py-1.5 whitespace-nowrap ${changed(r, c.idx) ? "bg-green-soft text-green" : ""} ${hit ? "outline-2 -outline-offset-2 outline-violet" : ""}`}>
                        {r.cells[c.idx]}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {s.rows.length > PAGE && (
        <div className="flex items-center gap-2 border-t border-line px-4 py-2 text-xs text-muted">
          <span className="tabular-nums">Rows {n(start + 1)}–{n(end)} of {n(s.rows.length)}</span>
          <button type="button" className="btn ml-auto px-2 py-1" disabled={start === 0} onClick={() => setStart(Math.max(0, start - PAGE))} aria-label="Previous rows"><ArrowLeft className="size-4" aria-hidden /></button>
          <button type="button" className="btn px-2 py-1" disabled={end >= s.rows.length} onClick={() => setStart(start + PAGE)} aria-label="Next rows"><ArrowRight className="size-4" aria-hidden /></button>
        </div>
      )}
      {view === "cleaned" && <p className="border-t border-line px-4 py-2 text-xs text-muted"><span className="mr-1 inline-block size-2.5 rounded-sm bg-green-soft ring-1 ring-green/40 align-middle" /> Changed by a fix. Row numbers refer to the uploaded file.</p>}
    </>
  );
}

// ── Downloads ────────────────────────────────────────────────
function Downloads({ original, cleaned, sheet, findings, actions, dismissed }: {
  original: Workbook; cleaned: Workbook; sheet: string; findings: Finding[]; actions: Action[]; dismissed: Set<string>;
}) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const multi = original.sheets.length > 1;

  async function xlsx() {
    setBusy(true);
    setMsg(null);
    try {
      const { buildCleanXlsx } = await import("@/lib/cleaner/parse");
      const bytes = await buildCleanXlsx(cleaned.sheets.map((s) => ({ name: s.name, rows: sheetTable(s) })));
      save(new Blob([bytes], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }), outName(original.fileName, "cleaned", "xlsx"));
      setMsg({ ok: true, text: "Cleaned Excel file downloaded." });
    } catch (e) {
      console.error(e);
      setMsg({ ok: false, text: "Export failed. Try again." });
    } finally {
      setBusy(false);
    }
  }
  const csv = () => {
    const s = cleaned.sheets.find((x) => x.name === sheet)!;
    save(new Blob([cleanedCsv(s)], { type: "text/csv;charset=utf-8" }), outName(multi ? `${original.fileName.replace(/\.[^.]+$/, "")} ${sheet}` : original.fileName, "cleaned", "csv"));
    setMsg({ ok: true, text: `Cleaned CSV${multi ? ` of “${sheet}”` : ""} downloaded.` });
  };
  const report = () => {
    save(new Blob([reportCsv(original, findings, actions, dismissed)], { type: "text/csv;charset=utf-8" }), outName(original.fileName, "issue-report", "csv"));
    setMsg({ ok: true, text: "Issue report downloaded." });
  };

  return (
    <section className="card" aria-label="Downloads">
      <div className="border-b border-line p-4">
        <h2 className="font-semibold">Download</h2>
        <p className="mt-0.5 text-sm text-muted">New files built from the original plus your {actions.length} applied change{actions.length === 1 ? "" : "s"}. The uploaded file is not changed.</p>
      </div>
      <div className="space-y-2 p-4">
        <button type="button" className="btn-primary w-full justify-center" disabled={busy} onClick={xlsx}>
          {busy ? <LoaderCircle className="size-4 animate-spin" aria-hidden /> : <Download className="size-4" aria-hidden />} Cleaned Excel (.xlsx){multi ? `, all ${original.sheets.length} sheets` : ""}
        </button>
        <button type="button" className="btn w-full justify-center" onClick={csv}><Download className="size-4" aria-hidden /> Cleaned CSV{multi ? ` (sheet “${sheet}”)` : ""}</button>
        <button type="button" className="btn w-full justify-center" onClick={report}><Download className="size-4" aria-hidden /> Issue report (.csv)</button>
        <p className="text-xs text-muted">CSV cells that start with =, +, - or @ are prefixed with &apos; so spreadsheet apps don&apos;t run them as formulas.</p>
        {msg && <p role="status" className={`flex items-start gap-1.5 text-sm ${msg.ok ? "text-green" : "text-red"}`}>{msg.ok ? <CheckCircle2 className="mt-0.5 size-4 shrink-0" aria-hidden /> : <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden />}{msg.text}</p>}
      </div>
    </section>
  );
}

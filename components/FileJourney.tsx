import { Check, CloudUpload, FileText, ScanText, ShieldCheck, Table2, X } from "lucide-react";
import type { DocStatus } from "@/lib/schema";

/** Where a file really is. Only real events move it: upload progress, the server's answer, the document's status. */
export type Stage = "upload" | "check" | "wait" | "read" | "done" | "failed";

const STOPS = [["Upload", CloudUpload], ["Check", ShieldCheck], ["Read", ScanText], ["Rows", Table2]] as const;
const AT: Record<Stage, number> = { upload: 0, check: 1, wait: 1.5, read: 2, done: 3, failed: 2 };
const SAYS: Record<Stage, string> = {
  upload: "Uploading", check: "Checking the file", wait: "Waiting its turn", read: "Reading the page", done: "Rows ready", failed: "Couldn't be read",
};

export const stageOf = (status?: DocStatus): Stage =>
  status === "processing" ? "read" : status === "failed" ? "failed" : status === "on_hold" ? "check" : !status || status === "queued" ? "wait" : "done";

/** ref: brings the journey on screen when it appears; on phones it starts below the fold. */
export const intoView = (el: HTMLElement | null) =>
  el?.scrollIntoView({ block: "center", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });

/** The file as a little page travelling Upload → Check → Read → Rows. `pct`: upload progress, when it is known. */
export function FileJourney({ name, stage, pct }: { name: string; stage: Stage; pct?: number }) {
  const at = stage === "upload" ? (pct ?? 50) / 100 : AT[stage];
  const left = `${(at / (STOPS.length - 1)) * 100}%`;
  const moving = stage !== "done" && stage !== "failed";
  const tone = stage === "failed" ? "bg-red" : stage === "done" ? "bg-green" : "bg-blue";
  return (
    <div className="text-left">
      <div className="mb-3 flex items-baseline gap-2 text-sm">
        <span className="min-w-0 truncate font-medium">{name}</span>
        <span className={`ml-auto shrink-0 text-xs tabular-nums ${stage === "failed" ? "text-red" : stage === "done" ? "text-green" : "text-blue"}`}>
          {SAYS[stage]}{stage === "upload" && pct !== undefined ? ` ${pct}%` : ""}
        </span>
      </div>
      <div className="relative mx-5 h-8" aria-hidden>
        <div className="absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 rounded-full bg-line" />
        <div className={`absolute top-1/2 left-0 h-1.5 -translate-y-1/2 overflow-hidden rounded-full transition-[width] duration-700 ease-out ${tone}`} style={{ width: left }}>
          {moving && <span className="fx-shine absolute inset-0" />}
        </div>
        {STOPS.map(([label, Icon], i) => (
          <span key={label} className={`absolute top-1/2 grid size-7 -translate-1/2 place-items-center rounded-full border-2 transition-colors duration-500 ${i < at || stage === "done" ? `border-transparent text-panel ${tone}` : "border-line bg-panel text-muted"}`} style={{ left: `${(i / (STOPS.length - 1)) * 100}%` }}>
            {i < at || stage === "done" ? <Check className="size-3.5" /> : <Icon className="size-3.5" />}
          </span>
        ))}
        {stage !== "done" && (
          <span className="absolute top-1/2 z-[1] -translate-1/2 transition-[left] duration-700 ease-out" style={{ left }}>
            <span className={`relative grid h-10 w-8 place-items-center overflow-hidden rounded-md border-2 bg-panel shadow-md ${stage === "failed" ? "border-red text-red" : "fx-bob border-blue text-blue"}`}>
              {stage === "failed" ? <X className="size-4" /> : <FileText className="size-4" />}
              {(stage === "read" || stage === "check") && <span className="fx-scan absolute inset-x-0 top-0 h-full" />}
            </span>
          </span>
        )}
      </div>
      <div className="mt-2 flex justify-between text-[11px] text-muted" aria-hidden>
        {STOPS.map(([label]) => <span key={label} className="w-10 text-center">{label}</span>)}
      </div>
    </div>
  );
}

/** A page being scanned, its values flying across and landing in a table. Decoration: say what is happening in text beside it. */
export function ReadingScene() {
  return (
    <div className="flex items-center justify-center gap-3" aria-hidden>
      <div className="relative h-28 w-20 overflow-hidden rounded-lg border-2 border-blue/40 bg-panel p-2.5 shadow-sm">
        <div className="mb-2 h-2 w-8 rounded-full bg-blue/60" />
        {["w-full", "w-4/5", "w-full", "w-3/5", "w-full", "w-2/3"].map((w, i) => <div key={i} className={`mb-1.5 h-1 rounded-full bg-line ${w}`} />)}
        <div className="fx-scan absolute inset-x-0 top-0 h-full" />
      </div>
      <div className="relative h-16 w-20">
        {[0, 1, 2].map((i) => <span key={i} className="fx-fly absolute left-0 h-2 w-5 rounded-full bg-blue" style={{ top: `${i * 24 + 4}px`, animationDelay: `${i * 0.45}s` }} />)}
      </div>
      <div className="grid w-28 grid-cols-3 gap-px overflow-hidden rounded-lg border-2 border-green/40 bg-line shadow-sm">
        {Array.from({ length: 18 }, (_, i) => (
          <span key={i} className={`grid h-[18px] place-items-center ${i < 3 ? "bg-green-soft" : "bg-panel"}`}>
            <span className={`h-1 w-3/5 rounded-full ${i < 3 ? "bg-green/60" : "fx-cell bg-blue"}`} style={i < 3 ? undefined : { animationDelay: `${(i - 3) * 0.15}s` }} />
          </span>
        ))}
      </div>
    </div>
  );
}

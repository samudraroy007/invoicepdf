"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { AlertCircle, CheckCircle2, CloudUpload, Copy, FileText, Info, LoaderCircle, RotateCw, X } from "lucide-react";
import { fileSize } from "@/lib/format";
import { isPhoto, photoPdfName, photoToPdf, shrinkPhoto } from "@/lib/photo";
import { SUPABASE_URL } from "@/lib/supabase/config";
import { applyResults, queueFiles, type QueueItem, type Uploaded, type UploadResult } from "@/lib/upload";
import { sendDirect } from "@/lib/upload-direct";
import { FileJourney, intoView } from "./FileJourney";

type ApiBody = { results?: (UploadResult & { fileName?: string })[]; error?: string } | null;

/** POST /api/documents with real upload progress (fetch can't report it) and cancellation. */
function send(form: FormData, onProgress: (pct: number) => void, xhrRef: { current: XMLHttpRequest | null }) {
  return new Promise<{ status: number; body: ApiBody }>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhrRef.current = xhr;
    xhr.open("POST", "/api/documents");
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(Math.round((e.loaded / e.total) * 100));
    xhr.onload = () => {
      let body: ApiBody = null;
      try { body = JSON.parse(xhr.responseText); } catch { /* non-JSON error page */ }
      resolve({ status: xhr.status, body });
    };
    xhr.onerror = () => reject(new Error("network"));
    xhr.onabort = () => reject(new Error("abort"));
    xhr.send(form);
  });
}

/** Photos are shrunk and become PDFs here, so size, checksum and duplicate checks all see the file that is stored. */
async function asPdf(file: File): Promise<File> {
  try {
    if (!isPhoto(new Uint8Array(await file.slice(0, 8).arrayBuffer()))) return file;
    return new File([(await photoToPdf(new Uint8Array(await (await shrinkPhoto(file)).arrayBuffer()))) as BlobPart], photoPdfName(file.name), { type: "application/pdf" });
  } catch {
    return file; // queueFiles then lists it as a file that can't be uploaded
  }
}

const ICON = {
  ready: <FileText className="size-4 text-muted" aria-hidden />,
  duplicate: <Copy className="size-4 text-orange" aria-hidden />,
  invalid: <AlertCircle className="size-4 text-red" aria-hidden />,
  rejected: <AlertCircle className="size-4 text-red" aria-hidden />,
  failed: <AlertCircle className="size-4 text-red" aria-hidden />,
  uploading: <LoaderCircle className="size-4 animate-spin text-accent" aria-hidden />,
  uploaded: <CheckCircle2 className="size-4 text-green" aria-hidden />,
};
const STATUS_TEXT: Partial<Record<QueueItem["status"], string>> = { ready: "Ready to upload", uploading: "Uploading…", uploaded: "Uploaded · extraction started" };

export function Dropzone({ maxMb, maxFiles, uploaded: initialUploaded, onUploaded, onQueue, directKey }: {
  maxMb: number; maxFiles: number; uploaded: Uploaded[]; onUploaded?: (ids: string[]) => void;
  /** Told whether the upload queue has any files in it. */
  onQueue?: (hasFiles: boolean) => void;
  /** The public Supabase key when PDFs go straight to Storage (DATA_STORE=supabase); unset = the multipart upload API. */
  directKey?: string;
}) {
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const files = useRef(new Map<string, File>());
  const xhrRef = useRef<XMLHttpRequest | null>(null);
  const cancelled = useRef(false);
  const [items, setItems] = useState<QueueItem[]>([]);
  const [uploaded, setUploaded] = useState(initialUploaded);
  const [over, setOver] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const busy = progress !== null;
  const hasFiles = items.length > 0;
  useEffect(() => onQueue?.(hasFiles), [onQueue, hasFiles]);

  // Leaving mid-upload would silently drop the request.
  useEffect(() => {
    if (!busy) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    addEventListener("beforeunload", warn);
    return () => removeEventListener("beforeunload", warn);
  }, [busy]);

  const update = (changes: Map<string, Partial<QueueItem>>) => setItems((list) => list.map((i) => (changes.has(i.key) ? { ...i, ...changes.get(i.key) } : i)));

  async function add(list: FileList | null) {
    const chosen = [...(list ?? [])];
    if (input.current) input.current.value = "";
    if (!chosen.length || busy) return;
    const picked: File[] = [];
    for (const f of chosen) picked.push(await asPdf(f)); // one at a time: photos are big in memory
    const added = queueFiles(items, picked, maxMb, uploaded);
    added.forEach((item, i) => files.current.set(item.key, picked[i]));
    setItems((list) => [...list, ...added]);
    setNotice(null);
  }

  function remove(key: string) {
    files.current.delete(key);
    setItems((list) => list.filter((i) => i.key !== key));
  }

  async function start(keys = items.filter((i) => i.status === "ready").map((i) => i.key)) {
    if (busy || !keys.length) return; // one upload at a time: no double submissions
    if (keys.length > maxFiles) return setNotice(`You can upload up to ${maxFiles} files at a time. Remove some files, then upload the rest afterwards.`);
    const form = new FormData();
    keys.forEach((k) => form.append("files", files.current.get(k)!));
    setNotice(null);
    setProgress(0);
    update(new Map(keys.map((k) => [k, { status: "uploading", message: undefined }])));
    try {
      cancelled.current = false;
      const { status, body } = directKey
        ? { status: 200, body: { results: await sendDirect(keys.map((k) => files.current.get(k)!), { url: SUPABASE_URL, key: directKey }, setProgress, xhrRef, cancelled) } as ApiBody }
        : await send(form, setProgress, xhrRef);
      if (Array.isArray(body?.results)) {
        const changes = applyResults(keys, body.results);
        update(changes);
        const ok = keys.filter((k) => changes.get(k)?.status === "uploaded");
        const at = new Date().toISOString();
        // Built before the files are released below: state updaters run later, during render.
        const recorded = body.results.flatMap((r, i) => (r.id ? [{ fileName: r.fileName ?? "", size: files.current.get(keys[i])!.size, createdAt: at }] : []));
        setUploaded((u) => [...u, ...recorded]);
        ok.forEach((k) => files.current.delete(k));
        if (ok.length) onUploaded?.(ok.map((k) => changes.get(k)!.id!));
        router.refresh();
      } else {
        const message = status >= 500 || !body?.error ? "The server couldn't accept the upload. Try again." : body.error;
        update(new Map(keys.map((k) => [k, { status: "failed", message }])));
      }
    } catch (e) {
      const cancelled = (e as Error).message === "abort";
      update(new Map(keys.map((k) => [k, cancelled
        ? { status: "ready", message: "Upload cancelled." }
        : { status: "failed", message: "Upload failed. Check your connection, then retry." }])));
    } finally {
      setProgress(null);
      xhrRef.current = null;
    }
  }

  const count = (s: QueueItem["status"]) => items.filter((i) => i.status === s).length;
  const ready = count("ready");
  const done = count("uploaded");
  const problems = count("invalid") + count("rejected") + count("failed");

  return (
    <div className="space-y-3">
      <label
        onDragOver={(e) => (e.preventDefault(), setOver(true))}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => (e.preventDefault(), setOver(false), add(e.dataTransfer.files))}
        className={`flex flex-col items-center justify-center gap-3 rounded-xl border-2 border-dashed px-6 py-10 text-center transition focus-within:ring-2 focus-within:ring-accent/30 ${busy ? "cursor-not-allowed opacity-60" : "cursor-pointer"} ${over ? "border-accent bg-accent-soft" : "border-line bg-panel hover:border-accent/50"}`}
      >
        <input ref={input} type="file" accept="application/pdf,.pdf,image/jpeg,image/png" multiple className="sr-only" disabled={busy} onChange={(e) => add(e.target.files)} />
        <span className="grid size-12 place-items-center rounded-full bg-accent-soft text-accent"><CloudUpload className="size-5" aria-hidden /></span>
        <span>
          <span className="block text-sm font-medium">Drop invoice PDFs or photos here, or click to choose files</span>
          <span className="mt-1 block text-xs text-muted">PDF, JPG or PNG · up to {maxMb} MB each · up to {maxFiles} files at a time</span>
        </span>
      </label>

      {items.length > 0 && (
        <section className="card" aria-label="Upload queue">
          <div className="flex flex-wrap items-center gap-2 border-b border-line p-3">
            <span className="px-1 text-sm text-muted">
              {items.length} file{items.length === 1 ? "" : "s"}
              {done > 0 && <> · <span className="text-green">{done} uploaded</span></>}
              {problems > 0 && <> · <span className="text-red">{problems} with problems</span></>}
            </span>
            <div className="ml-auto flex flex-wrap gap-2">
              {busy ? (
                <button type="button" className="btn" onClick={() => ((cancelled.current = true), xhrRef.current?.abort())} disabled={progress === 100}>Cancel upload</button>
              ) : (
                <>
                  {items.some((i) => !["ready", "duplicate", "failed"].includes(i.status)) && (
                    <button type="button" className="btn" onClick={() => setItems((l) => l.filter((i) => ["ready", "duplicate", "failed"].includes(i.status)))}>Clear finished</button>
                  )}
                  {count("failed") > 0 && <button type="button" className="btn" onClick={() => start(items.filter((i) => i.status === "failed").map((i) => i.key))}><RotateCw className="size-4" aria-hidden /> Retry failed</button>}
                  <button type="button" className="btn-primary" disabled={!ready} onClick={() => start()}>
                    <CloudUpload className="size-4" aria-hidden /> Upload {ready || ""} file{ready === 1 ? "" : "s"}
                  </button>
                </>
              )}
            </div>
          </div>

          {busy && (
            <div ref={intoView} className="border-b border-line p-4" role="progressbar" aria-valuenow={progress!} aria-valuemin={0} aria-valuemax={100} aria-label="Upload progress">
              <FileJourney name={count("uploading") === 1 ? items.find((i) => i.status === "uploading")!.name : `${count("uploading")} files`} stage={progress! < 100 ? "upload" : "check"} pct={progress!} />
            </div>
          )}
          {notice && <p role="alert" className="border-b border-line bg-red-soft px-4 py-2 text-sm text-red">{notice}</p>}

          <ul className="max-h-96 divide-y divide-line overflow-y-auto" aria-live="polite">
            {items.map((i) => (
              <li key={i.key} className="flex items-start gap-3 px-4 py-2.5">
                <span className="mt-0.5 shrink-0">{ICON[i.status]}</span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-baseline gap-x-2">
                    <span className="truncate text-sm font-medium">{i.name}</span>
                    <span className="text-xs text-muted">{fileSize(i.size)}</span>
                  </div>
                  <p className={`text-xs ${i.status === "uploaded" ? "text-green" : i.status === "duplicate" ? "text-orange" : ["invalid", "rejected", "failed"].includes(i.status) ? "text-red" : "text-muted"}`}>
                    {i.message ?? STATUS_TEXT[i.status]}
                  </p>
                  {i.notes?.map((n) => <p key={n} className="mt-0.5 flex items-start gap-1 text-xs text-muted"><Info className="mt-0.5 size-3 shrink-0" aria-hidden />{n}</p>)}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {i.status === "uploaded" && i.id && <Link href={`/app/documents/${i.id}`} className="btn px-2 py-1 text-xs">Review</Link>}
                  {i.status === "duplicate" && !busy && (
                    <button type="button" className="btn px-2 py-1 text-xs" onClick={() => update(new Map([[i.key, { status: "ready", message: undefined }]]))}>Upload anyway</button>
                  )}
                  {i.status === "failed" && !busy && <button type="button" className="btn px-2 py-1 text-xs" onClick={() => start([i.key])}>Retry</button>}
                  {!["uploading", "uploaded"].includes(i.status) && (
                    <button type="button" className="grid size-8 place-items-center rounded-lg text-muted hover:bg-side hover:text-ink disabled:opacity-50" onClick={() => remove(i.key)} disabled={busy} aria-label={`Remove ${i.name}`}>
                      <X className="size-4" aria-hidden />
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>

          {done > 0 && !busy && (
            <div className="flex flex-wrap items-center gap-2 border-t border-line bg-green-soft/50 px-4 py-3 text-sm">
              <CheckCircle2 className="size-4 text-green" aria-hidden />
              <span>{done} uploaded. Extraction runs in the background; results appear below and on the Documents page.</span>
              <Link href="/app/documents" className="btn ml-auto">Go to documents</Link>
            </div>
          )}
        </section>
      )}
    </div>
  );
}

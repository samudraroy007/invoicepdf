"use client";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { CloudUpload, LoaderCircle } from "lucide-react";

type Result = { fileName: string; id?: string; error?: string };

/** POST /api/documents with upload progress (fetch cannot report upload progress). */
function send(form: FormData, onProgress: (pct: number) => void): Promise<{ status: number; body: { results?: Result[]; error?: string } }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/documents");
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(Math.round((e.loaded / e.total) * 100));
    xhr.onload = () => {
      try { resolve({ status: xhr.status, body: JSON.parse(xhr.responseText) }); } catch { reject(new Error("bad response")); }
    };
    xhr.onerror = () => reject(new Error("network"));
    xhr.send(form);
  });
}

export function Dropzone({ compact = false, maxMb = 20, onUploaded }: { compact?: boolean; maxMb?: number; onUploaded?: (ids: string[]) => void }) {
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string; rejected: Result[] } | null>(null);
  const busy = progress !== null;

  async function upload(list: FileList | null) {
    const all = [...(list ?? [])];
    if (!all.length) return;
    // Quick checks in the browser; the server re-validates file contents.
    const rejected: Result[] = [];
    const files = all.filter((f) => {
      const error = !/\.pdf$/i.test(f.name) && f.type !== "application/pdf" ? "Not a PDF file" : f.size > maxMb * 1024 * 1024 ? `File is larger than ${maxMb} MB` : null;
      if (error) rejected.push({ fileName: f.name, error });
      return !error;
    });
    setMessage(null);
    if (!files.length) {
      setMessage({ ok: false, text: "No files uploaded", rejected });
      return;
    }
    setProgress(0);
    const form = new FormData();
    files.forEach((f) => form.append("files", f));
    try {
      const { body } = await send(form, setProgress);
      const results: Result[] = body.results ?? [];
      const ok = results.filter((r) => r.id).length;
      rejected.push(...results.filter((r) => r.error));
      setMessage({ ok: ok > 0, text: body.error ?? `${ok} file${ok === 1 ? "" : "s"} queued for extraction`, rejected });
      router.refresh();
      if (ok) onUploaded?.(results.flatMap((r) => (r.id ? [r.id] : [])));
    } catch {
      setMessage({ ok: false, text: "Upload failed. Check your connection and try again.", rejected });
    } finally {
      setProgress(null);
      if (input.current) input.current.value = "";
    }
  }

  return (
    <div>
      <label
        onDragOver={(e) => (e.preventDefault(), setOver(true))}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => (e.preventDefault(), setOver(false), !busy && upload(e.dataTransfer.files))}
        className={`flex cursor-pointer items-center justify-center gap-3 rounded-xl border-2 border-dashed text-center transition focus-within:ring-2 focus-within:ring-violet/30 ${compact ? "px-4 py-3" : "flex-col px-6 py-12"} ${over ? "border-violet bg-violet-soft" : "border-line bg-side hover:border-violet/50"}`}
      >
        <input ref={input} type="file" accept="application/pdf,.pdf" multiple className="sr-only" disabled={busy} onChange={(e) => upload(e.target.files)} />
        <span className={`grid place-items-center rounded-full bg-panel text-violet shadow-sm ${compact ? "size-8" : "size-12"}`}>
          {busy ? <LoaderCircle className="size-5 animate-spin" aria-hidden /> : <CloudUpload className="size-5" aria-hidden />}
        </span>
        <span>
          <span className="block text-sm font-medium">{busy ? (progress < 100 ? `Uploading… ${progress}%` : "Checking files…") : "Drop invoice PDFs here or click to browse"}</span>
          {!compact && !busy && <span className="mt-1 block text-xs text-muted">Multiple files at once · digital or scanned PDFs · max {maxMb} MB each</span>}
        </span>
        {busy && !compact && (
          <span className="h-1.5 w-full max-w-xs overflow-hidden rounded-full bg-line" role="progressbar" aria-valuenow={progress} aria-valuemin={0} aria-valuemax={100} aria-label="Upload progress">
            <span className="block h-full rounded-full bg-violet transition-[width]" style={{ width: `${progress}%` }} />
          </span>
        )}
      </label>
      {message && (
        <div role="status" className={`mt-2 rounded-lg px-3 py-2 text-sm ${message.ok ? "bg-green-soft text-green" : "bg-red-soft text-red"}`}>
          {message.text}
          {message.rejected.map((r, k) => (
            <div key={k} className="text-red">✕ {r.fileName}: {r.error}</div>
          ))}
        </div>
      )}
    </div>
  );
}

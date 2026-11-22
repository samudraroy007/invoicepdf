"use client";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { CloudUpload, LoaderCircle } from "lucide-react";

type Result = { fileName: string; id?: string; error?: string };

export function Dropzone({ compact = false, onUploaded }: { compact?: boolean; onUploaded?: (ids: string[]) => void }) {
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string; rejected: Result[] } | null>(null);

  async function upload(list: FileList | null) {
    const files = [...(list ?? [])];
    if (!files.length) return;
    setBusy(true);
    setMessage(null);
    const form = new FormData();
    files.forEach((f) => form.append("files", f));
    try {
      const res = await fetch("/api/documents", { method: "POST", body: form });
      const body = await res.json();
      const results: Result[] = body.results ?? [];
      const ok = results.filter((r) => r.id).length;
      const rejected = results.filter((r) => r.error);
      setMessage({ ok: ok > 0, text: body.error ?? `${ok} file${ok === 1 ? "" : "s"} queued for extraction`, rejected });
      router.refresh();
      if (ok) onUploaded?.(results.flatMap((r) => (r.id ? [r.id] : [])));
    } catch {
      setMessage({ ok: false, text: "Upload failed. Check your connection and try again.", rejected: [] });
    } finally {
      setBusy(false);
      if (input.current) input.current.value = "";
    }
  }

  return (
    <div>
      <label
        onDragOver={(e) => (e.preventDefault(), setOver(true))}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => (e.preventDefault(), setOver(false), upload(e.dataTransfer.files))}
        className={`flex cursor-pointer items-center justify-center gap-3 rounded-xl border-2 border-dashed text-center transition ${compact ? "px-4 py-3" : "flex-col px-6 py-10"} ${over ? "border-violet bg-violet-soft" : "border-line bg-side hover:border-violet/50"}`}
      >
        <input ref={input} type="file" accept="application/pdf,.pdf" multiple className="sr-only" disabled={busy} onChange={(e) => upload(e.target.files)} />
        <span className={`grid place-items-center rounded-full bg-panel text-violet shadow-sm ${compact ? "size-8" : "size-12"}`}>
          {busy ? <LoaderCircle className="size-5 animate-spin" /> : <CloudUpload className="size-5" />}
        </span>
        <span>
          <span className="block text-sm font-medium">{busy ? "Uploading…" : "Drop invoice PDFs here or click to browse"}</span>
          {!compact && <span className="mt-1 block text-xs text-muted">Multiple files at once · digital or scanned PDFs · max 20 MB each</span>}
        </span>
      </label>
      {message && (
        <div role="status" className={`mt-2 rounded-lg px-3 py-2 text-sm ${message.ok ? "bg-green-soft text-green" : "bg-red-soft text-red"}`}>
          {message.text}
          {message.rejected.map((r) => (
            <div key={r.fileName} className="text-red">✕ {r.fileName}: {r.error}</div>
          ))}
        </div>
      )}
    </div>
  );
}

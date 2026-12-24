// Browser side of a direct upload: POST /api/uploads for a slot, the PDF straight to Supabase Storage through the SDK's
// uploadToSignedUrl, then POST /api/uploads/<intentId>/finalize. The PDF never passes through the app server. Holds only
// the public URL and publishable key; the signed token authorizes this one server-chosen path and is never logged.
import { createClient } from "@supabase/supabase-js";
import type { UploadResult } from "./upload.ts";

type Result = UploadResult & { fileName?: string };
type Intent = { intentId?: string; path?: string; token?: string; finalized?: boolean; error?: string };
type Abortable = { current: { abort(): void } | null };
/** The fetch the SDK sends the upload through; built per file so it can report that file's progress. */
export type Transport = (onProgress: (pct: number) => void, ref: Abortable) => typeof fetch;

/** fetch over XMLHttpRequest: fetch can't report upload progress. The SDK still builds the URL, headers and body. */
export const xhrTransport: Transport = (onProgress, ref) => (input, init = {}) => new Promise<Response>((resolve, reject) => {
  const xhr = new XMLHttpRequest();
  ref.current = xhr;
  xhr.open(init.method ?? "GET", input instanceof Request ? input.url : String(input));
  new Headers(init.headers).forEach((v, k) => xhr.setRequestHeader(k, v));
  xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(Math.round((e.loaded / e.total) * 100));
  xhr.onload = () => resolve(new Response([204, 205, 304].includes(xhr.status) ? null : xhr.responseText, { status: xhr.status, statusText: xhr.statusText }));
  xhr.onerror = () => reject(new TypeError("network")); // also a CORS refusal: the browser doesn't say which
  xhr.onabort = () => reject(new DOMException("aborted", "AbortError"));
  xhr.send((init.body ?? null) as XMLHttpRequestBodyInit | null);
});

const json = <T>(res: Response) => res.json().catch(() => null) as Promise<T | null>;

/** What Storage's refusal means for this file. Only the status and code are kept, never the message or URL. */
function storageFailure(error: { status?: number; statusCode?: string }): Result | "duplicate" {
  const code = String(error.statusCode ?? "");
  const status = error.status;
  // The path is unique to this intent and only its signed token can write it, with upsert off: an object already there
  // was put by an earlier attempt of this same intent, which is reused only for the same name, size and SHA-256. That is
  // not proof: finalize hashes the stored object and refuses it unless it is exactly this file. Never overwritten.
  if (status === 409 || code === "409") return "duplicate";
  if (status === 413 || code === "413") return { error: "File storage refused this file: it is too large.", retry: false };
  if (status === 415 || code === "415") return { error: "File storage refused this file: only PDF files can be uploaded.", retry: false };
  if (status && status >= 500) return { error: "File storage is temporarily unavailable. Try again shortly.", retry: true };
  if (status) return { error: "The upload link expired or is no longer valid. Try again to get a new one.", retry: true }; // retry issues a fresh signed URL
  return { error: "Couldn't reach file storage. Check your connection, or whether a firewall, VPN or browser extension blocks it, then retry.", retry: true };
}

/**
 * One file at a time. Never throws: each file gets a result in order, the same shape POST /api/documents returns, so a
 * failure or cancel affects only the files not finished yet.
 */
export async function sendDirect(files: File[], storage: { url: string; key: string }, onProgress: (pct: number) => void, ref: Abortable, cancelled: { current: boolean }, transport: Transport = xhrTransport, finish = (intentId: string) => fetch(`/api/uploads/${intentId}/finalize`, { method: "POST" })): Promise<Result[]> {
  let part: (pct: number) => void = () => {};
  const bucket = createClient(storage.url, storage.key, {
    accessToken: async () => null, // no session or auth client: the signed token is the only authority needed
    global: { fetch: transport((p) => part(p), ref) },
  }).storage.from("documents");
  const out: Result[] = [];
  for (const [i, file] of files.entries()) {
    part = (p) => onProgress(Math.round(((i + p / 100) / files.length) * 100));
    out.push(await (async (): Promise<Result> => {
      const stopped: Result = { error: "Upload cancelled.", retry: true };
      try {
        if (cancelled.current) return stopped;
        // Identifies this exact file: a retry reuses its intent, a different file with the same name and size doesn't.
        const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", await file.arrayBuffer())), (b) => b.toString(16).padStart(2, "0")).join("");
        if (cancelled.current) return stopped;
        const res = await fetch("/api/uploads", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ fileName: file.name, size: file.size, type: file.type || "application/pdf", sha256 }) });
        const intent = await json<Intent>(res);
        // finalized: the server already holds this exact file (a retry after a lost reply), so nothing is uploaded again.
        const done = res.ok && intent?.finalized === true && !!intent.intentId;
        if (!done && (!res.ok || !intent?.intentId || !intent.path || !intent.token)) return { error: (res.status >= 500 ? undefined : intent?.error) ?? "The server couldn't accept the upload. Try again.", retry: res.status >= 500 };
        // The bucket only takes application/pdf, and the multipart part's type comes from the Blob, so it is set here.
        const { error } = done ? { error: null } : await bucket.uploadToSignedUrl(intent!.path!, intent!.token!, new Blob([file], { type: "application/pdf" }));
        if (cancelled.current) return stopped;
        if (error) {
          const e = error as { status?: number; statusCode?: string };
          const outcome = storageFailure(e);
          if (outcome !== "duplicate") {
            console.warn(`[upload] storage refused the upload: ${JSON.stringify({ status: e.status ?? null, code: e.statusCode ?? null })}`);
            return outcome;
          }
        }
        part(100);
        const fin = await finish(intent!.intentId!);
        const body = await json<Result>(fin);
        if (fin.ok && body?.id) return body;
        return { error: (fin.status >= 500 ? undefined : body?.error) ?? "The file couldn't be saved. Try again.", retry: body?.retry === true || fin.status >= 500 };
      } catch {
        return cancelled.current ? stopped : { error: "Upload failed. Check your connection, then retry.", retry: true };
      } finally {
        ref.current = null;
      }
    })());
  }
  return out;
}

// Server-side Razorpay API calls (a few lines of fetch instead of the SDK). Keys are server-only env vars. No Next.js
// import, because the scheduled dispatcher (netlify/dispatch.ts) bundles this file.
import "server-only";

const API = "https://api.razorpay.com/v1";

export const razorpayKeyId =() => process.env.RAZORPAY_KEY_ID?.trim() || undefined;

export class RazorpayError extends Error {
  readonly status: number;
  readonly description: string;
  constructor(status: number, description: string) {
    super(`Razorpay error ${status}`);
    this.status = status;
    this.description = description;
  }
}

/** One Razorpay API call. Throws RazorpayError with Razorpay's error description (never the keys). */
export async function razorpay<T = Record<string, unknown>>(method: "GET" | "POST" | "PATCH", path: string, body?: unknown): Promise<T> {
  const id = razorpayKeyId();
  const secret = process.env.RAZORPAY_KEY_SECRET?.trim();
  if (!id || !secret) throw new RazorpayError(0, "Razorpay keys are not set");
  const res = await fetch(API + path, {
    method,
    headers: { authorization: "Basic " + Buffer.from(`${id}:${secret}`).toString("base64"), ...(body !== undefined && { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new RazorpayError(res.status, String(json?.error?.description ?? ""));
  return json as T;
}

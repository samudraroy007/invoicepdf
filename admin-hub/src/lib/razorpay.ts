// Server only: reads the secret key (no NEXT_PUBLIC_). Imported only from server components and server actions.
/** Razorpay API call with the same keys as the main app: POST when a body is given, otherwise GET. Server only. */
export async function razorpay<T = unknown>(path: string, body?: unknown): Promise<T> {
  const id = process.env.RAZORPAY_KEY_ID?.trim(), secret = process.env.RAZORPAY_KEY_SECRET?.trim();
  if (!id || !secret) throw new Error("RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET are not set on this admin site.");
  const res = await fetch("https://api.razorpay.com/v1" + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: "Basic " + Buffer.from(`${id}:${secret}`).toString("base64"), "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
    cache: "no-store",
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Razorpay ${res.status}: ${json?.error?.description || "request failed"}`);
  return json as T;
}

import { NextResponse } from "next/server";
import { alert } from "@/lib/alert";
import { handleWebhook } from "@/lib/billing";
import { billingDb, razorpay } from "@/lib/razorpay";
import { logRepoError, toRepoError } from "@/lib/repo/errors";

/**
 * Razorpay webhook. The only place a subscription's status, plan or period changes. The raw body is verified before
 * anything is parsed. Answers 200 for everything it has dealt with (including events of the other project sharing the
 * account); 503 only when the database failed, so Razorpay retries.
 */
export async function POST(req: Request) {
  const raw = await req.text();
  try {
    const { status, result } = await handleWebhook(billingDb.client, raw, req.headers, process.env.RAZORPAY_WEBHOOK_SECRET, (path, body) => razorpay(body === undefined ? "GET" : "POST", path, body));
    if (status !== 200) console.warn(`[billing] webhook rejected: ${result}`);
    return NextResponse.json({ ok: status === 200 }, { status });
  } catch (e) {
    logRepoError(toRepoError("razorpay_webhook", e));
    await alert("billing: Razorpay webhook failed", e);
    return NextResponse.json({ ok: false }, { status: 503 });
  }
}

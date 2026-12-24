import { NextResponse } from "next/server";
import { inboundAuthorized, inboundDomain, receive } from "@/lib/inbound";
import { integrations } from "@/lib/integrations-db";
import { logRepoError, toRepoError } from "@/lib/repo/errors";

/**
 * Postmark's inbound webhook. 200 for everything dealt with, including mail to unknown addresses; 503 makes Postmark
 * send it again. shortcut: Netlify refuses bodies over 6 MB before this runs, so about 4 MB of attachments per email;
 * put a direct-to-Storage receiver in front if customers hit it.
 */
export async function POST(req: Request) {
  if (!inboundAuthorized(req.headers.get("authorization"))) return NextResponse.json({ ok: false }, { status: 403 });
  if (!inboundDomain() || !integrations.client) return NextResponse.json({ ok: false }, { status: 503 });
  const mail = await req.json().catch(() => null);
  if (!mail || typeof mail !== "object") return NextResponse.json({ ok: false }, { status: 400 });
  try {
    const result = await receive(mail);
    return NextResponse.json({ result }, { status: result === "retry" ? 503 : 200 });
  } catch (e) {
    logRepoError(toRepoError("inbound_email", e));
    return NextResponse.json({ ok: false }, { status: 503 });
  }
}

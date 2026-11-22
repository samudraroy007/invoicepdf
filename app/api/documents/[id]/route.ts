import { after, NextResponse } from "next/server";
import { isId, mutate, read } from "@/lib/db";
import { processMany, revalidate } from "@/lib/pipeline";
import { InvoiceSchema } from "@/lib/schema";

type Ctx = { params: Promise<{ id: string }> };
const notFound = () => NextResponse.json({ error: "Not found" }, { status: 404 });

export async function GET(_: Request, { params }: Ctx) {
  const { id } = await params;
  const doc = isId(id) && read().documents.find((d) => d.id === id);
  return doc ? NextResponse.json(doc) : notFound();
}

/**
 * { invoice }           save corrections (re-runs checks)
 * { action: "review" }  accept as reviewed
 * { action: "reprocess" }
 */
export async function PATCH(req: Request, { params }: Ctx) {
  const { id } = await params;
  if (!isId(id)) return notFound();
  const body = await req.json().catch(() => ({}));

  if (body.action === "reprocess") {
    const ok = mutate((db) => {
      const d = db.documents.find((x) => x.id === id);
      if (!d || d.status === "processing") return false;
      Object.assign(d, { status: "queued", error: null, updatedAt: new Date().toISOString() });
      return true;
    });
    if (!ok) return NextResponse.json({ error: "Not found or already processing" }, { status: 409 });
    after(() => processMany([id]));
    return NextResponse.json({ ok: true });
  }

  const parsed = body.invoice === undefined ? null : InvoiceSchema.safeParse(body.invoice);
  if (parsed && !parsed.success) return NextResponse.json({ error: "Invalid invoice data", details: parsed.error.issues }, { status: 400 });

  const doc = mutate((db) => {
    const d = db.documents.find((x) => x.id === id);
    if (!d || !d.invoice) return null;
    if (d.status === "queued" || d.status === "processing") return "busy" as const; // extraction would overwrite the edit
    if (parsed) {
      d.invoice = parsed.data;
      revalidate(d, db.documents);
      d.status = d.issues.length ? "needs_review" : "ready";
    }
    if (body.action === "review") d.status = "ready";
    d.updatedAt = new Date().toISOString();
    return d;
  });
  if (doc === "busy") return NextResponse.json({ error: "Document is being processed. Try again when it finishes." }, { status: 409 });
  return doc ? NextResponse.json(doc) : notFound();
}

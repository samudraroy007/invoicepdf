import { after, NextResponse } from "next/server";
import { isId } from "@/lib/db";
import { ownerId, unauthorized } from "@/lib/owner";
import { processMany, revalidateAll } from "@/lib/pipeline";
import { repo } from "@/lib/repo";
import { diffInvoices, MAX_CORRECTIONS } from "@/lib/review";
import { dropInvalidPages, InvoiceSchema } from "@/lib/schema";

type Ctx = { params: Promise<{ id: string }> };
const notFound = () => NextResponse.json({ error: "Not found" }, { status: 404 });

export async function GET(_: Request, { params }: Ctx) {
  const owner = await ownerId();
  if (!owner) return unauthorized();
  const doc = await repo.getDocument(owner, (await params).id);
  return doc ? NextResponse.json(doc) : notFound();
}

/**
 * { invoice }           save corrections (re-runs checks, records what changed)
 * { action: "review" }  accept as reviewed
 * { action: "continue" } extract a file held for quality warnings
 * { action: "reprocess", discardCorrections? } refused while saved corrections exist unless discardCorrections is true
 */
export async function PATCH(req: Request, { params }: Ctx) {
  const owner = await ownerId();
  if (!owner) return unauthorized();
  const { id } = await params;
  if (!isId(id)) return notFound();
  const body = await req.json().catch(() => ({}));

  if (body.action === "reprocess" || body.action === "continue") {
    const at = new Date().toISOString();
    const result = await repo.updateDocuments(owner, (docs) => {
      const d = docs.find((x) => x.id === id);
      if (!d || d.status === "processing" || d.status === "queued") return "busy";
      if (body.action === "continue" && d.status !== "on_hold") return "busy";
      if (body.action === "reprocess" && d.status === "on_hold") return "held"; // only an explicit "continue" accepts the warnings
      if (d.review?.corrections.length && body.discardCorrections !== true) return "corrections";
      if (d.status === "on_hold" && d.quality) d.quality.acknowledgedAt = at; // the user saw the warnings and chose to go on
      Object.assign(d, { status: "queued", error: null, updatedAt: at });
      return "ok";
    });
    if (result === "corrections")
      return NextResponse.json({ error: "This invoice has saved corrections that reprocessing would replace. Confirm to continue.", code: "has_corrections" }, { status: 409 });
    if (result === "held") return NextResponse.json({ error: "This file is waiting for a decision on its quality warnings. Open it to continue or replace it.", code: "on_hold" }, { status: 409 });
    if (result !== "ok") return NextResponse.json({ error: "Not found or already processing" }, { status: 409 });
    after(() => processMany(owner, [id]));
    return NextResponse.json({ ok: true });
  }

  const parsed = body.invoice === undefined ? null : InvoiceSchema.safeParse(body.invoice);
  if (parsed && !parsed.success) return NextResponse.json({ error: "Invalid invoice data", details: parsed.error.issues }, { status: 400 });

  const doc = await repo.updateDocuments(owner, (docs) => {
    const d = docs.find((x) => x.id === id);
    if (!d || !d.invoice) return null;
    if (d.status === "queued" || d.status === "processing") return "busy" as const; // extraction would overwrite the edit
    const at = new Date().toISOString();
    const review = (d.review ??= { reviewedAt: null, corrections: [] });
    if (parsed) {
      const invoice = dropInvalidPages(parsed.data);
      const changes = diffInvoices(d.invoice, invoice, at);
      review.corrections = [...review.corrections, ...changes].slice(-MAX_CORRECTIONS);
      if (changes.length) review.reviewedAt = null; // changed since the review: it needs reviewing again
      d.invoice = invoice;
      d.status = "needs_review";
      revalidateAll(docs, owner); // a changed number or total can create or clear a duplicate on another document
    }
    if (body.action === "review") {
      d.status = "ready";
      review.reviewedAt = at;
    }
    d.updatedAt = at;
    return d;
  });
  if (doc === "busy") return NextResponse.json({ error: "Document is being processed. Try again when it finishes." }, { status: 409 });
  return doc ? NextResponse.json(doc) : notFound();
}

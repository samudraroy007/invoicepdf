import fs from "node:fs";
import Anthropic from "@anthropic-ai/sdk";
import { mutate, pdfPath } from "./db.ts";
import { extractInvoice } from "./extract.ts";
import type { Doc } from "./schema.ts";
import { validateInvoice } from "./validate.ts";

const now = () => new Date().toISOString();

export function revalidate(doc: Doc, all: Doc[]) {
  const others = all.filter((d) => d.id !== doc.id && d.invoice).map((d) => d.invoice!);
  doc.issues = doc.invoice ? validateInvoice(doc.invoice, others) : [];
}

/** After documents are removed, drop duplicate warnings that pointed at them. */
export function revalidateAll(all: Doc[]) {
  for (const d of all) {
    if (!d.invoice) continue;
    revalidate(d, all);
    if (d.status === "needs_review" && !d.issues.length) d.status = "ready";
  }
}

export async function processDocument(id: string) {
  const claimed = mutate((db) => {
    const d = db.documents.find((x) => x.id === id);
    if (!d || d.status === "processing") return false; // idempotent: never run the same doc twice at once
    Object.assign(d, { status: "processing", error: null, updatedAt: now() });
    return true;
  });
  if (!claimed) return;

  try {
    const { invoice, extractor } = await extractInvoice(fs.readFileSync(pdfPath(id)));
    mutate((db) => {
      const d = db.documents.find((x) => x.id === id);
      if (!d) return; // deleted while processing
      Object.assign(d, { invoice, extractor, updatedAt: now() });
      revalidate(d, db.documents);
      d.status = d.issues.length ? "needs_review" : "ready";
    });
  } catch (e) {
    console.error(`[pipeline] doc ${id} failed:`, (e as Error).message); // message only, never document contents
    mutate((db) => {
      const d = db.documents.find((x) => x.id === id);
      if (d) Object.assign(d, { status: "failed", error: friendly(e as Error), updatedAt: now() });
    });
  }
}

function friendly(e: Error) {
  const s = (e as { status?: number }).status;
  if (s === 401) return "AI provider rejected the API key. Check the key in .env.local (or the host's environment).";
  if (s === 429) return "AI provider rate limit reached. Wait a minute, then Reprocess.";
  if (s && s >= 500) return "AI provider is temporarily unavailable. Reprocess in a few minutes.";
  if (e instanceof Anthropic.APIConnectionError) return "Couldn't reach the AI provider. Check the server's internet connection, then Reprocess.";
  if (e.name === "ZodError" || e.name === "SyntaxError") return "AI returned data in an unexpected shape. Reprocess to try again.";
  return e.message || "Unknown error";
}

/** Runs a batch with limited concurrency so big uploads don't hit rate limits. */
export async function processMany(ids: string[], concurrency = 3) {
  const queue = [...ids];
  await Promise.all(
    Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
      for (let id; (id = queue.shift()); ) await processDocument(id);
    }),
  );
}

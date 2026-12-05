// Duplicate flags under scoped (non-whole-history) writes: every scenario's result must equal a full revalidateAll over
// the owner's documents. Concurrency is forced with gates on repo.updateDocumentsIn, never with sleeps.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { beforeEach, test, type TestContext } from "node:test";
import * as docRoute from "../app/api/documents/[id]/route.ts";
import { savePdf } from "../lib/db.ts";
import { extractAndSave, revalidateAll } from "../lib/pipeline.ts";
import { repo } from "../lib/repo/index.ts";
import { emptyInvoice, type Doc, type Invoice } from "../lib/schema.ts";
import { mutateStore, readStore } from "./store.ts";
import { signInAs, USER_A, USER_B } from "./supabase-server-stub.mjs";
import { buildPdf } from "./synthetic-pdf.ts";

const SAMPLE = fs.readFileSync("samples/sample-invoice.pdf");
const inv = (supplierName: string | null, invoiceNumber = "INV-1", total = 100): Invoice =>
  ({ ...emptyInvoice(), supplierName, invoiceNumber, total, invoiceDate: "2026-01-05" });

function add(p: Partial<Doc> = {}, pdf?: Buffer): Doc {
  const at = new Date().toISOString();
  const d: Doc = { id: randomUUID(), userId: USER_A, fileName: `${randomUUID()}.pdf`, size: 1, pages: 1, status: "needs_review", extractor: null, error: null, invoice: null, issues: [], createdAt: at, updatedAt: at, ...p };
  if (pdf) savePdf(d.id, pdf);
  mutateStore((db) => void db.documents.push(d));
  return d;
}
const get = (id: string) => readStore().documents.find((d) => d.id === id)!;
const dups = (id: string) => get(id).issues.filter((i) => i.kind === "duplicate").map((i) => i.relatedId).sort();
/** Settles the seeded documents' flags the way the old whole-history code did. */
const settle = (u = USER_A) => repo.updateDocuments(u, (docs) => revalidateAll(docs, u));

/** The scoped result equals a full re-check of every one of the owner's documents. */
function assertMatchesFullRecheck(u = USER_A) {
  const mine = readStore().documents.filter((d) => d.userId === u);
  const full: Doc[] = structuredClone(mine);
  revalidateAll(full, u);
  const plain = (x: unknown) => JSON.parse(JSON.stringify(x)); // as stored: undefined fields dropped
  for (const d of full) assert.deepEqual(mine.find((x) => x.id === d.id)!.issues, plain(d.issues), `issues of ${d.fileName}`);
}

const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const patch = (id: string, body: unknown) =>
  docRoute.PATCH(new Request(`http://test.local/api/documents/${id}`, { method: "PATCH", body: JSON.stringify(body) }), ctx(id));

/** The next `n` repo.updateDocumentsIn calls wait for open(); allReached resolves once all `n` are waiting. */
function gate(t: TestContext, n: number) {
  const real = repo.updateDocumentsIn.bind(repo);
  let arrived = 0;
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  let reached!: () => void;
  const allReached = new Promise<void>((r) => (reached = r));
  t.mock.method(repo, "updateDocumentsIn", (async (u: string, ids: string[], fn: never, lease?: never) => {
    if (arrived < n) {
      if (++arrived === n) reached();
      await opened;
    }
    return real(u, ids, fn, lease);
  }) as typeof repo.updateDocumentsIn);
  return { open, allReached };
}

beforeEach(() => {
  mutateStore((db) => Object.assign(db, { documents: [], exports: [] }));
  signInAs(USER_A);
});

test("two identical invoices extracted concurrently (both scopes taken before either save) flag each other", async (t) => {
  const a = add({ status: "processing" }, SAMPLE);
  const b = add({ status: "processing" }, SAMPLE);
  const g = gate(t, 2); // each extraction's first save waits until both have computed their scope
  const runs = [extractAndSave(USER_A, a.id), extractAndSave(USER_A, b.id)];
  await g.allReached;
  g.open();
  assert.deepEqual(await Promise.all(runs), ["extracted", "extracted"]);
  assert.deepEqual([dups(a.id), dups(b.id)], [[b.id], [a.id]]);
  assertMatchesFullRecheck();
});

test("PATCH moving an invoice from the old supplier to a new one clears the old flags and sets the new ones", async () => {
  const x = add({ invoice: inv("Old Co") });
  const y = add({ invoice: inv("Old Co") });
  const z = add({ invoice: inv("New Co") });
  await settle();
  assert.deepEqual([dups(x.id), dups(y.id), dups(z.id)], [[y.id], [x.id], []]);

  assert.equal((await patch(y.id, { invoice: inv("New Co") })).status, 200);
  assert.deepEqual([dups(x.id), dups(y.id), dups(z.id)], [[], [z.id], [y.id]]);
  assertMatchesFullRecheck();
});

test("supplier normalization variants are one duplicate group", async () => {
  const x = add({ invoice: inv("ACME Ltd.") });
  const y = add({ invoice: inv("Other") });
  await settle();
  assert.equal((await patch(y.id, { invoice: inv("acme ltd") })).status, 200);
  assert.deepEqual([dups(x.id), dups(y.id)], [[y.id], [x.id]]);
  assertMatchesFullRecheck();
});

test("missing and empty supplier names are handled the same as a full re-check", async () => {
  add({ invoice: inv(null) });
  const y = add({ invoice: inv("Somebody") });
  const z = add({ invoice: inv("Somebody", "INV-9") });
  await settle();
  assert.equal((await patch(y.id, { invoice: inv("") })).status, 200);
  assert.equal((await patch(z.id, { invoice: inv("   ", "INV-9") })).status, 200);
  assertMatchesFullRecheck();
});

test("a document whose issue points at the edited one is re-checked even with another supplier key", async () => {
  const y = add({ invoice: inv("Target Co") });
  // A stale flag (e.g. a second step that failed): another supplier, still pointing at y.
  const x = add({ invoice: inv("Elsewhere"), issues: [{ field: "invoiceNumber", kind: "duplicate", severity: "error", page: null, message: "Duplicate", relatedId: y.id }] });
  assert.equal((await patch(y.id, { invoice: inv("Target Co", "INV-2") })).status, 200);
  assert.deepEqual(dups(x.id), []);
  assertMatchesFullRecheck();
});

test("an extraction that reads nothing clears the flags that pointed at the document's old invoice", async () => {
  const x = add({ invoice: inv("Old Co") });
  const y = add({ status: "processing", invoice: inv("Old Co") }, buildPdf([{ text: ["Meeting notes", "Discuss the quarterly plan with the team", "Synthetic test document"] }]));
  await settle();
  assert.deepEqual(dups(x.id), [y.id]);
  assert.equal(await extractAndSave(USER_A, y.id), "empty");
  assert.equal(get(y.id).invoice, null);
  assert.deepEqual(dups(x.id), []);
  assertMatchesFullRecheck();
});

test("PATCH whose scope was taken before a concurrent extraction saved into its supplier group still flags both", async (t) => {
  const x = add({ status: "processing" }, SAMPLE);
  await extractAndSave(USER_A, x.id);
  const sample = get(x.id).invoice!;
  assert.equal((await patch(x.id, { invoice: { ...sample, supplierName: "Somebody Else" } })).status, 200);
  const y = add({ status: "processing" }, SAMPLE);

  const g = gate(t, 1); // the PATCH's write waits (its scope is taken: y has no invoice yet)
  const edit = patch(x.id, { invoice: sample });
  await g.allReached;
  assert.equal(await extractAndSave(USER_A, y.id), "extracted"); // x is under another supplier: no duplicate yet
  assert.deepEqual(dups(y.id), []);
  g.open();
  const res = await edit;
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).issues.filter((i: { kind: string }) => i.kind === "duplicate").map((i: { relatedId: string }) => i.relatedId), [y.id], "the response has the re-checked flags");
  assert.deepEqual([dups(x.id), dups(y.id)], [[y.id], [x.id]]);
  assertMatchesFullRecheck();
});

test("PATCH never reads or flags another account's identical invoice, and another account can't PATCH it", async () => {
  const mine = add({ invoice: inv("Shared Co") });
  const theirs = add({ userId: USER_B, invoice: inv("Shared Co") });
  const twin = add({ userId: USER_B, invoice: inv("Shared Co") });
  await settle(USER_B);
  const before = get(theirs.id);
  assert.deepEqual(dups(theirs.id), [twin.id]);

  assert.equal((await patch(mine.id, { invoice: inv("Shared Co", "INV-1", 100) })).status, 200);
  assert.deepEqual(dups(mine.id), []);
  assert.deepEqual(get(theirs.id), before, "untouched");

  signInAs(USER_B);
  assert.equal((await patch(mine.id, { invoice: inv("Hijack") })).status, 404);
  assert.equal(get(mine.id).invoice!.supplierName, "Shared Co");
  assertMatchesFullRecheck(USER_A);
  assertMatchesFullRecheck(USER_B);
});

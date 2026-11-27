// Two signed-in users sharing one store: neither can list, open, edit, reprocess, download, export or delete the
// other's documents, even with the exact id. The session comes from tests/supabase-server-stub.mjs.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { beforeEach, test } from "node:test";
import * as docs from "../app/api/documents/route.ts";
import * as doc from "../app/api/documents/[id]/route.ts";
import * as file from "../app/api/documents/[id]/file/route.ts";
import * as exp from "../app/api/export/route.ts";
import { pdfPath, savePdf } from "../lib/db.ts";
import { repo } from "../lib/repo/index.ts";
import { mutateStore, readStore } from "./store.ts";
import type { Doc } from "../lib/schema.ts";
import { pagesThisMonth } from "../lib/usage.ts";
import { runAfter } from "./next-server-stub.mjs";
import { signInAs, USER_A, USER_B } from "./supabase-server-stub.mjs";

const SAMPLE = fs.readFileSync("samples/sample-invoice.pdf");
const URL_ = "http://test.local";
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const json = (method: string, body: unknown) =>
  new Request(URL_, { method, body: JSON.stringify(body), headers: { "content-type": "application/json" } });
const stored = (id: string) => readStore().documents.find((d) => d.id === id)!;

/** Upload the sample as `user` and run its background job. */
async function uploadAs(user: string): Promise<Doc> {
  signInAs(user);
  const fd = new FormData();
  fd.append("files", new File([new Uint8Array(SAMPLE)], "sample-invoice.pdf", { type: "application/pdf" }));
  const { results } = await (await docs.POST(new Request(`${URL_}/api/documents`, { method: "POST", body: fd }))).json();
  await runAfter();
  return stored(results[0].id);
}

beforeEach(() => {
  for (const d of readStore().documents) fs.rmSync(pdfPath(d.id), { force: true });
  mutateStore((db) => Object.assign(db, { documents: [], exports: [] }));
  signInAs(USER_A);
});

test("uploads are owned by the session user; a userId sent by the client is ignored", async () => {
  signInAs(USER_A);
  const fd = new FormData();
  fd.append("files", new File([new Uint8Array(SAMPLE)], "a.pdf", { type: "application/pdf" }));
  fd.append("userId", USER_B);
  const { results } = await (await docs.POST(new Request(`${URL_}/api/documents?userId=${USER_B}`, { method: "POST", body: fd }))).json();
  assert.equal(stored(results[0].id).userId, USER_A);
});

test("listing: each user sees only their own documents", async () => {
  const a = await uploadAs(USER_A);
  const b = await uploadAs(USER_B);
  signInAs(USER_A);
  assert.deepEqual((await (await docs.GET()).json()).map((d: Doc) => d.id), [a.id]);
  signInAs(USER_B);
  assert.deepEqual((await (await docs.GET()).json()).map((d: Doc) => d.id), [b.id]);
  assert.deepEqual((await repo.listDocuments(USER_A)).map((d) => d.id), [a.id]);
});

test("details and PDF: another user's id gives the same 404 as an unknown id", async () => {
  const a = await uploadAs(USER_A);
  signInAs(USER_B);
  assert.equal((await doc.GET(new Request(URL_), ctx(a.id))).status, 404);
  assert.equal((await file.GET(new Request(URL_), ctx(a.id))).status, 404);
  assert.equal(await repo.getDocument(USER_B, a.id), undefined);
  signInAs(USER_A);
  assert.equal((await doc.GET(new Request(URL_), ctx(a.id))).status, 200);
  assert.equal((await file.GET(new Request(URL_), ctx(a.id))).status, 200);
});

test("editing invoice fields and review: refused for another user, document unchanged", async () => {
  const a = await uploadAs(USER_A);
  signInAs(USER_B);
  const edit = await doc.PATCH(json("PATCH", { invoice: { ...a.invoice!, total: 1 } }), ctx(a.id));
  assert.equal(edit.status, 404);
  assert.equal((await doc.PATCH(json("PATCH", { action: "review" }), ctx(a.id))).status, 404);
  assert.deepEqual(stored(a.id), a);

  signInAs(USER_A);
  const saved = await (await doc.PATCH(json("PATCH", { invoice: { ...a.invoice!, total: 1 } }), ctx(a.id))).json();
  assert.equal(saved.invoice.total, 1);
  assert.equal(saved.review.corrections.length, 1);
});

test("reprocess and continue: refused for another user, nothing queued", async () => {
  const a = await uploadAs(USER_A);
  signInAs(USER_B);
  for (const action of ["reprocess", "continue"]) {
    const res = await doc.PATCH(json("PATCH", { action, discardCorrections: true }), ctx(a.id));
    assert.notEqual(res.status, 200, action);
  }
  await runAfter();
  assert.deepEqual(stored(a.id), a);

  signInAs(USER_A);
  assert.equal((await doc.PATCH(json("PATCH", { action: "reprocess" }), ctx(a.id))).status, 200);
});

test("export: only the user's own documents, by id or 'everything'; history is per user", async () => {
  const a = await uploadAs(USER_A);
  const b = await uploadAs(USER_B);
  signInAs(USER_B);
  assert.equal((await exp.GET(new Request(`${URL_}/api/export?format=csv&ids=${a.id}`))).status, 400);
  assert.equal((await exp.GET(new Request(`${URL_}/api/export?format=csv&ids=${a.id},${b.id}`))).status, 200);
  assert.equal((await exp.GET(new Request(`${URL_}/api/export?format=xlsx`))).status, 200);
  assert.deepEqual((await repo.listExports(USER_B)).map((e) => e.docIds), [[b.id], [b.id]]);
  assert.deepEqual(await repo.listExports(USER_A), []);
});

test("delete: another user's ids are ignored and their PDF stays", async () => {
  const a = await uploadAs(USER_A);
  const b = await uploadAs(USER_B);
  signInAs(USER_B);
  assert.equal((await (await docs.DELETE(json("DELETE", { ids: [a.id, b.id] }))).json()).removed, 1);
  assert.ok(stored(a.id));
  assert.ok(fs.existsSync(pdfPath(a.id)));
  assert.ok(!fs.existsSync(pdfPath(b.id)));
});

test("duplicate detection compares only one user's documents", async () => {
  const a1 = await uploadAs(USER_A);
  const b = await uploadAs(USER_B); // same invoice, other account: not a duplicate, and nothing about A leaks into B's flags
  assert.ok(!b.issues.some((i) => i.kind === "duplicate"));
  assert.ok(!stored(a1.id).issues.some((i) => i.kind === "duplicate"));

  const a2 = await uploadAs(USER_A);
  assert.equal(a2.issues.find((i) => i.kind === "duplicate")?.relatedId, a1.id);
  assert.ok(!stored(b.id).issues.some((i) => i.kind === "duplicate"));
});

test("dashboard counts and usage are per user", async () => {
  await uploadAs(USER_A);
  await uploadAs(USER_A);
  await uploadAs(USER_B);
  assert.equal((await repo.listDocuments(USER_A)).length, 2);
  assert.equal(pagesThisMonth(await repo.listDocuments(USER_A)), 2 * pagesThisMonth(await repo.listDocuments(USER_B)));
  assert.equal(pagesThisMonth(await repo.listDocuments(randomUUID())), 0);
});

test("signed out: every document API answers 401 and changes nothing", async () => {
  const a = await uploadAs(USER_A);
  signInAs(null);
  const fd = new FormData();
  fd.append("files", new File([new Uint8Array(SAMPLE)], "a.pdf", { type: "application/pdf" }));
  const responses = [
    await docs.GET(),
    await docs.POST(new Request(URL_, { method: "POST", body: fd })),
    await docs.DELETE(json("DELETE", { ids: [a.id] })),
    await doc.GET(new Request(URL_), ctx(a.id)),
    await doc.PATCH(json("PATCH", { action: "review" }), ctx(a.id)),
    await doc.PATCH(json("PATCH", { action: "reprocess" }), ctx(a.id)),
    await file.GET(new Request(URL_), ctx(a.id)),
    await exp.GET(new Request(`${URL_}/api/export?format=csv`)),
  ];
  assert.deepEqual(responses.map((r) => r.status), Array(responses.length).fill(401));
  assert.deepEqual(readStore().documents, [a]);
  assert.deepEqual(readStore().exports, []);
});

test("legacy documents without an owner are hidden from everyone and kept intact", async () => {
  const { invoice } = await uploadAs(USER_A);
  mutateStore((db) => void (db.documents = []));
  const id = randomUUID();
  const at = new Date().toISOString();
  savePdf(id, SAMPLE);
  const legacy = { id, fileName: "old.pdf", size: SAMPLE.length, pages: 1, status: "ready", extractor: "heuristic", error: null, invoice, issues: [], createdAt: at, updatedAt: at };
  mutateStore((db) => void db.documents.push(legacy as unknown as Doc)); // stored before ownership existed: no userId
  const mine = await uploadAs(USER_A); // the same invoice: must not be matched against the unowned copy

  for (const user of [USER_A, USER_B]) {
    signInAs(user);
    assert.ok(!(await (await docs.GET()).json()).some((d: Doc) => d.id === id));
    assert.equal((await doc.GET(new Request(URL_), ctx(id))).status, 404);
    assert.equal((await file.GET(new Request(URL_), ctx(id))).status, 404);
    assert.equal((await doc.PATCH(json("PATCH", { action: "reprocess" }), ctx(id))).status, 409);
    assert.equal((await (await docs.DELETE(json("DELETE", { ids: [id] }))).json()).removed, 0);
  }
  assert.ok(!mine.issues.some((i) => i.kind === "duplicate"));
  assert.deepEqual(stored(id), legacy);
  assert.ok(fs.existsSync(pdfPath(id)));
});

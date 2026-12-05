// Storage abstraction against an in-memory mock: no real Storage calls.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RepoError } from "../lib/repo/errors.ts";
import { resetSupabaseAdmin } from "../lib/supabase/admin.ts";
import { assertPdfKey, BUCKET, deletePdf, downloadPdf, pdfKey, uploadPdf } from "../lib/storage.ts";
import { mockStorage } from "./storage-mock.ts";

const U = "a1111111-1111-4111-8111-111111111111";
const D = "22222222-2222-4222-8222-222222222222";
const KEY = `${U}/${D}.pdf`;
const PDF = Buffer.from("%PDF-1.4 fake");

const code = (p: Promise<unknown>) => p.then(() => "ok", (e) => (e instanceof RepoError ? e.code : "other"));

test("upload, download, delete round trip on the documents bucket", async () => {
  const m = mockStorage();
  assert.equal(pdfKey(U, D), KEY);
  await uploadPdf(KEY, PDF, m.client);
  assert.equal(m.objects.get(KEY)?.contentType, "application/pdf");
  assert.deepEqual(m.calls.upserts, [false]);
  assert.deepEqual(new Set(m.calls.buckets), new Set([BUCKET]));
  assert.deepEqual(await downloadPdf(KEY, m.client), PDF);
  await deletePdf(KEY, m.client);
  assert.equal(m.objects.size, 0);
  await deletePdf(KEY, m.client); // idempotent
  assert.equal(await code(downloadPdf(KEY, m.client)), "not_found");
});

test("invalid keys are rejected before any Storage call", async () => {
  const m = mockStorage();
  const bad = ["", "a.pdf", `${U}/${D}.png`, `${D}.pdf`, `../${U}/${D}.pdf`, `${U}/../${D}.pdf`, `${U}/${D}.pdf/x`, `/${U}/${D}.pdf`, `${U.toUpperCase()}/${D}.pdf`, `${U}\\${D}.pdf`, `${U}/${D}.pdf\n`, null, 5];
  for (const k of bad) {
    for (const fn of [uploadPdf, downloadPdf, deletePdf]) assert.equal(await code((fn as (k: string, ...r: unknown[]) => Promise<unknown>)(k as string, PDF, m.client)), "validation", String(k));
    assert.throws(() => assertPdfKey("x", k));
  }
  assert.equal(m.calls.buckets.length, 0);
  assert.throws(() => pdfKey("local", D)); // non-UUID owner can't even build a key
});

test("duplicate upload does not overwrite", async () => {
  const m = mockStorage();
  await uploadPdf(KEY, PDF, m.client);
  assert.equal(await code(uploadPdf(KEY, Buffer.from("other"), m.client)), "conflict");
  assert.deepEqual(m.objects.get(KEY)?.bytes, PDF);
});

test("provider errors become safe RepoErrors with no provider text", async () => {
  const m = mockStorage();
  const leak = "sb_secret_LEAK https://x.supabase.co/storage bucket documents";
  const cases: [unknown, string][] = [
    [{ status: 403, message: leak }, "config"],
    [{ status: 413, message: leak }, "validation"],
    [{ status: 500, message: leak }, "unavailable"],
    [new Error(leak), "unavailable"],
  ];
  for (const [raw, want] of cases) {
    m.state.fail = raw;
    try {
      await uploadPdf(KEY, PDF, m.client);
      assert.fail("expected an error");
    } catch (e) {
      assert.ok(e instanceof RepoError);
      assert.equal(e.code, want);
      for (const s of [e.message, String(e), JSON.stringify(e)]) assert.ok(!/LEAK|supabase|documents/.test(s), s);
    }
  }
});

test("missing or invalid admin configuration fails safely", async () => {
  const saved = process.env.SUPABASE_SERVICE_ROLE_KEY;
  try {
    for (const key of [undefined, "sb_publishable_FAKE"]) {
      if (key) process.env.SUPABASE_SERVICE_ROLE_KEY = key;
      else delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      resetSupabaseAdmin();
      for (const p of [uploadPdf(KEY, PDF), downloadPdf(KEY), deletePdf(KEY)]) assert.equal(await code(p), "config");
    }
  } finally {
    if (saved === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = saved;
    resetSupabaseAdmin();
  }
});

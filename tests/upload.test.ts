import assert from "node:assert/strict";
import { test } from "node:test";
import { applyResults, precheck, queueFiles, sanitizeFileName } from "../lib/upload.ts";

const pdf = (name: string, size = 1000) => ({ name, size, type: "application/pdf" });

test("browser checks: type, empty and size limit", () => {
  assert.equal(precheck(pdf("a.pdf"), 20), null);
  assert.equal(precheck({ name: "scan.PDF", size: 5, type: "" }, 20), null);
  assert.match(precheck({ name: "photo.jpg", size: 5, type: "image/jpeg" }, 20)!, /Only PDF, JPG and PNG/);
  assert.equal(precheck(pdf("a.pdf", 0), 20), "This file is empty.");
  assert.equal(precheck(pdf("a.pdf", 21 * 1024 * 1024), 20), "Larger than the 20 MB limit.");
  assert.equal(precheck(pdf("a.pdf", 20 * 1024 * 1024), 20), null);
});

test("queue flags duplicates within the list and against earlier uploads", () => {
  const uploaded = [{ fileName: "INV _1_.pdf", size: 1000, createdAt: "2026-11-01T10:00:00Z" }];
  const first = queueFiles([], [pdf("a.pdf"), pdf("a.pdf"), pdf("INV #1#.pdf"), { name: "b.txt", size: 5, type: "text/plain" }], 20, uploaded, 1);
  assert.deepEqual(first.map((i) => i.status), ["ready", "invalid", "duplicate", "invalid"]);
  assert.equal(first[1].message, "Already in this list.");
  assert.match(first[2].message!, /uploaded on Nov 1, 2026/);

  // Adding the same file again later is still caught; a rejected copy doesn't block a new attempt.
  const again = queueFiles(first, [pdf("a.pdf")], 20, uploaded, 2);
  assert.equal(again[0].status, "invalid");
  const retry = queueFiles([{ ...first[0], status: "rejected" }], [pdf("a.pdf")], 20, [], 3);
  assert.equal(retry[0].status, "ready");
  assert.equal(new Set([...first, ...again].map((i) => i.key)).size, first.length + again.length);
  // A copy that already finished uploading doesn't block: it's offered as "uploaded before" with Upload anyway.
  const done = queueFiles([{ ...first[0], status: "uploaded" }], [pdf("a.pdf")], 20, [{ fileName: "a.pdf", size: first[0].size, createdAt: "2026-11-02T10:00:00Z" }], 4);
  assert.equal(done[0].status, "duplicate");
});

test("server results map back to the files in the order they were sent", () => {
  const out = applyResults(["k1", "k2", "k3"], [{ id: "id-1" }, { error: "PDF has no pages" }]);
  assert.deepEqual(out.get("k1"), { status: "uploaded", id: "id-1", message: undefined });
  assert.deepEqual(out.get("k2"), { status: "rejected", message: "PDF has no pages" });
  assert.equal(out.get("k3")!.status, "rejected");
});

test("a server storage failure is retryable, not a rejection", () => {
  const out = applyResults(["k1", "k2"], [{ error: "Storage is temporarily unavailable. Try again shortly.", retry: true }, { id: "id-2" }]);
  assert.deepEqual(out.get("k1"), { status: "failed", message: "Storage is temporarily unavailable. Try again shortly." });
  assert.equal(out.get("k2")!.status, "uploaded");
});

test("a file held for quality warnings keeps its reasons; other files in the batch are unaffected", () => {
  const out = applyResults(["a", "b"], [
    { id: "id-a", hold: { title: "low quality", reasons: ["Low resolution: about 90 DPI (page 1)"] }, notes: ["Scanned pages"] },
    { id: "id-b" },
  ]);
  assert.deepEqual(out.get("a"), { status: "held", id: "id-a", message: "low quality", reasons: ["Low resolution: about 90 DPI (page 1)"], notes: ["Scanned pages"] });
  assert.deepEqual(out.get("b"), { status: "uploaded", id: "id-b", message: undefined });
});

test("stored names match the upload API's cleanup", () => {
  assert.equal(sanitizeFileName("../../evil<script>.pdf"), ".._.._evil_script_.pdf");
  assert.equal(sanitizeFileName(""), "document.pdf");
});

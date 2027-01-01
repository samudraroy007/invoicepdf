import assert from "node:assert/strict";
import { test } from "node:test";
import { isFinal, mergeDocs, pollDelay, applyResults, precheck, queueFiles, sanitizeFileName } from "../lib/upload.ts";
import type { DocStatus } from "../lib/schema.ts";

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

test("stored names match the upload API's cleanup", () => {
  assert.equal(sanitizeFileName("../../evil<script>.pdf"), ".._.._evil_script_.pdf");
  assert.equal(sanitizeFileName(""), "document.pdf");
});

test("progress checks: a failed check keeps the file waiting, and checks stay under the API limit", () => {
  const known: { id: string; status: DocStatus }[] = [{ id: "a", status: "ready" }, { id: "b", status: "queued" }];
  assert.deepEqual(mergeDocs(["a", "b", "c"], known, []), known); // every check failed: nothing is lost or finished
  assert.equal(mergeDocs(["a", "b", "c"], known, []).filter(isFinal).length, 1);
  assert.deepEqual(mergeDocs(["a", "b"], known, [{ id: "b", status: "failed" }]).map((d) => d.status), ["ready", "failed"]);
  for (const files of [1, 10, 50]) assert.ok((files * 60_000) / pollDelay(files) <= 150, `${files} files`);
});

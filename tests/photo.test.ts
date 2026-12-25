import assert from "node:assert/strict";
import { test } from "node:test";
import { deflateSync } from "node:zlib";
import { getDocumentProxy } from "unpdf";
import { isPhoto, photoPdfName, photoToPdf, shrinkPhoto } from "../lib/photo.ts";
import { assessQuality, inspectPage, toGray } from "../lib/quality.ts";
import { getResolvedPDFJS } from "unpdf";
import { scanImage } from "./synthetic-pdf.ts";

// 120 x 80, EXIF orientation 6 (phone held upright): made with Pillow.
const JPEG = Buffer.from("/9j/4AAQSkZJRgABAQAAAQABAAD/4QAiRXhpZgAATU0AKgAAAAgAAQESAAMAAAABAAYAAAAAAAD/2wBDABQODxIPDRQSEBIXFRQYHjIhHhwcHj0sLiQySUBMS0dARkVQWnNiUFVtVkVGZIhlbXd7gYKBTmCNl4x9lnN+gXz/2wBDARUXFx4aHjshITt8U0ZTfHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHz/wAARCABQAHgDASIAAhEBAxEB/8QAGQABAQEAAwAAAAAAAAAAAAAAAAYEAwUH/8QAIxABAAAEBQUBAAAAAAAAAAAAAAECAwQRFlOS0QUGNXOyUf/EABkBAQADAQEAAAAAAAAAAAAAAAABAwQGAv/EAB0RAQABAwUAAAAAAAAAAAAAAAABAgMTBBEUMTL/2gAMAwEAAhEDEQA/AOkAYnTDT0zydp7pPqDM09M8nae6T6gmO3mvzL0MBsc2AAAAAAAAAAj8q32rb7puDKt9q2+6bhYCvHS2c26j8q32rb7puHNZ9tXlC8oVp6lCMtOpLNGEJo44Qjj+KoMdKJ1l2Y2AFjIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//Z", "base64");

const chunk = (type: string, data: Buffer) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  return Buffer.concat([len, Buffer.from(type, "latin1"), data, Buffer.alloc(4)]); // CRC isn't checked
};
/** A PNG whose row y uses filter `y % 5`, so every filter is exercised. */
function png(w: number, h: number, bpp: number, color: number, px: Uint8Array, interlace = 0) {
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w); head.writeUInt32BE(h, 4);
  head.set([8, color, 0, 0, interlace], 8);
  const s = w * bpp, raw = Buffer.alloc(h * (s + 1));
  for (let y = 0; y < h; y++) {
    const f = y % 5;
    raw[y * (s + 1)] = f;
    for (let i = 0; i < s; i++) {
      const a = i >= bpp ? px[y * s + i - bpp] : 0, b = y ? px[(y - 1) * s + i] : 0, c = y && i >= bpp ? px[(y - 1) * s + i - bpp] : 0;
      const p = a + b - c, d = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)];
      const guess = [0, a, b, (a + b) >> 1, d[0] <= d[1] && d[0] <= d[2] ? a : d[1] <= d[2] ? b : c][f];
      raw[y * (s + 1) + 1 + i] = px[y * s + i] - guess;
    }
  }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", head), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
const open = async (b: Uint8Array) => getDocumentProxy(new Uint8Array(await photoToPdf(b)));

/** The page's one image, decoded by pdf.js, as gray. */
async function pixels(b: Uint8Array) {
  const page = await (await open(b)).getPage(1);
  const { OPS } = await getResolvedPDFJS();
  const ops = await page.getOperatorList();
  const id = ops.argsArray[ops.fnArray.indexOf(OPS.paintImageXObject)][0] as string;
  return toGray(await new Promise((r) => (id.startsWith("g_") ? page.commonObjs : page.objs).get(id, r)))!;
}

test("a JPG becomes one page, turned the way the phone was held", async () => {
  assert.ok(isPhoto(JPEG));
  const pdf = await open(JPEG);
  assert.equal(pdf.numPages, 1);
  const page = await pdf.getPage(1);
  assert.equal(page.rotate, 90);
  const v = page.getViewport({ scale: 1 });
  assert.deepEqual([Math.round(v.width), Math.round(v.height)], [528, 792], "landscape pixels, shown upright");
  const gray = await pixels(JPEG);
  assert.ok(gray[0] < 100 && gray.at(-1)! > 230, "the image itself decodes");
  assert.deepEqual(await photoToPdf(JPEG), await photoToPdf(JPEG), "same photo, same bytes: duplicate checks rely on it");
});

test("PNG: gray, RGB and see-through images decode to the right pixels, with every row filter", async () => {
  const w = 7, h = 11, n = w * h;
  const g = Uint8Array.from({ length: n }, (_, i) => (i * 37) % 256);
  assert.deepEqual([...await pixels(png(w, h, 1, 0, g))], [...g]);
  const rgb = Uint8Array.from({ length: n * 3 }, (_, i) => g[Math.floor(i / 3)]);
  assert.deepEqual([...await pixels(png(w, h, 3, 2, rgb))], [...g]);
  const rgba = Uint8Array.from({ length: n * 4 }, (_, i) => (i % 4 === 3 ? (Math.floor(i / 4) % 2 ? 255 : 0) : g[Math.floor(i / 4)]));
  assert.deepEqual([...await pixels(png(w, h, 4, 6, rgba))], [...g].map((v, i) => (i % 2 ? v : 255)), "transparent = white paper");
});

test("a sharp photo of a bill passes the scan quality checks", async () => {
  const { W, H, px } = scanImage({ dpi: 150 });
  const pdf = await open(png(W, H, 1, 0, px));
  const { OPS } = await getResolvedPDFJS();
  assert.equal((await inspectPage(await pdf.getPage(1), OPS as unknown as Record<string, number>, true)).dpi, 150);
  const q = await assessQuality(pdf, false);
  assert.ok("quality" in q && q.quality.kind === "scanned");
  assert.deepEqual(q.quality.warnings.filter((x) => x.level === "warning"), []);
});

test("damaged, interlaced, oversized and non-image files are refused with a plain message", async () => {
  const good = png(4, 4, 4, 6, new Uint8Array(64));
  const huge = Buffer.from(good);
  huge.writeUInt32BE(60_000, 16); huge.writeUInt32BE(60_000, 20);
  for (const b of [good.subarray(0, 50), JPEG.subarray(0, 60), png(4, 4, 1, 0, new Uint8Array(16), 1), Buffer.from("hello"), Buffer.alloc(0)])
    await assert.rejects(photoToPdf(b), /damaged or in a format/);
  await assert.rejects(photoToPdf(huge), /too large/);
  assert.ok(!isPhoto(Buffer.from("%PDF-1.4")));
  assert.equal(photoPdfName("IMG_1.JPEG"), "IMG_1.pdf");
});

test("shrinking: where the browser can't do it (no canvas, as here), the original is kept", async () => {
  const file = new Blob([JPEG as BlobPart]);
  assert.equal(await shrinkPhoto(file), file);
});

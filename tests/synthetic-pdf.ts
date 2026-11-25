// Builds synthetic test PDFs (no real documents): digital text pages and "scanned" image pages with controllable
// resolution, contrast, blur, skew and handwriting-style ink annotations.
import { deflateSync } from "node:zlib";

export type ScanOptions = {
  dpi?: number; // pixels per inch of the page image
  ink?: number; // 0-255 gray of the "printed" marks
  paper?: number; // 0-255 gray of the background
  blur?: number; // box-blur radius in pixels
  skewDeg?: number; // rotate the content by this many degrees
  blank?: boolean; // no marks at all
  sideways?: boolean; // content rotated 90°
};

export type PageSpec = { text: string[] } | { scan: ScanOptions; ink?: boolean };

/** Grayscale page image with lines of word-like blocks, like a printed invoice seen by a scanner. */
export function scanImage(o: ScanOptions = {}) {
  const dpi = o.dpi ?? 200, ink = o.ink ?? 20, paper = o.paper ?? 245;
  const W = Math.round(8.5 * dpi), H = Math.round(11 * dpi);
  let rnd = 12345;
  const rand = () => ((rnd = (rnd * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  // Layout in page inches: rows every 0.3", glyphs ~0.07" wide, 0.11" tall, words separated by gaps.
  const glyphs: [number, number, number, number][] = [];
  if (!o.blank) {
    for (let row = 1; row < 34; row++) {
      let x = 0.8;
      const y = 0.6 + row * 0.28;
      const end = 1.5 + rand() * 5.8;
      while (x < end) {
        const word = 2 + Math.floor(rand() * 7);
        for (let g = 0; g < word; g++, x += 0.085) glyphs.push([x, y, 0.065, 0.11]);
        x += 0.12;
      }
    }
  }
  const px = new Uint8Array(W * H).fill(paper);
  const rad = ((o.sideways ? 90 : 0) + (o.skewDeg ?? 0)) * (Math.PI / 180);
  const cos = Math.cos(rad), sin = Math.sin(rad), cx = W / 2, cy = H / 2;
  for (const [gx, gy, gw, gh] of glyphs) {
    // Rasterize each glyph rectangle through the rotation (sample the rotated rect's bounding box).
    const corners = [[gx, gy], [gx + gw, gy], [gx, gy + gh], [gx + gw, gy + gh]].map(([a, b]) => {
      const X = a * dpi - cx, Y = b * dpi - cy;
      return [cx + X * cos - Y * sin, cy + X * sin + Y * cos];
    });
    const xs = corners.map((c) => c[0]), ys = corners.map((c) => c[1]);
    for (let y = Math.max(0, Math.floor(Math.min(...ys))); y <= Math.min(H - 1, Math.ceil(Math.max(...ys))); y++)
      for (let x = Math.max(0, Math.floor(Math.min(...xs))); x <= Math.min(W - 1, Math.ceil(Math.max(...xs))); x++) {
        const X = x - cx, Y = y - cy; // inverse-rotate back to layout space
        const lx = (cx + X * cos + Y * sin) / dpi, ly = (cy - X * sin + Y * cos) / dpi;
        if (lx >= gx && lx <= gx + gw && ly >= gy && ly <= gy + gh) px[y * W + x] = ink;
      }
  }
  return { W, H, px: o.blur ? boxBlur(px, W, H, o.blur) : px };
}

function boxBlur(src: Uint8Array, W: number, H: number, r: number) {
  const pass = (a: Uint8Array, horizontal: boolean) => {
    const out = new Uint8Array(a.length);
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        let s = 0, n = 0;
        for (let k = -r; k <= r; k++) {
          const xx = horizontal ? x + k : x, yy = horizontal ? y : y + k;
          if (xx >= 0 && xx < W && yy >= 0 && yy < H) {
            s += a[yy * W + xx];
            n++;
          }
        }
        out[y * W + x] = s / n;
      }
    return out;
  };
  return pass(pass(src, true), false);
}

/** Assembles a PDF from pages. Text pages use Helvetica; scan pages hold one full-page grayscale image. */
export function buildPdf(pages: PageSpec[]): Buffer {
  const objs: (string | Buffer)[] = [];
  const add = (o: string | Buffer) => objs.push(o) && objs.length; // returns object number
  add(""); // 1: catalog (filled in below)
  add(""); // 2: pages
  const font = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const kids: number[] = [];
  for (const p of pages) {
    let content: string, resources: string, annots = "";
    if ("text" in p) {
      content = p.text.map((t, i) => `BT /F1 11 Tf 50 ${780 - i * 16} Td (${t.replace(/[()\\]/g, "\\$&")}) Tj ET`).join("\n");
      resources = `<< /Font << /F1 ${font} 0 R >> >>`;
    } else {
      const img = scanImage(p.scan);
      const data = deflateSync(img.px);
      const im = add(Buffer.concat([
        Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${img.W} /Height ${img.H} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ${data.length} >>\nstream\n`, "latin1"),
        data, Buffer.from("\nendstream", "latin1"),
      ]));
      content = "q 612 0 0 792 0 0 cm /Im1 Do Q";
      resources = `<< /XObject << /Im1 ${im} 0 R >> >>`;
      if (p.ink) annots = ` /Annots [${add("<< /Type /Annot /Subtype /Ink /Rect [100 100 300 160] /InkList [[100 120 150 160 200 110 250 150 300 120]] /C [0 0 1] >>")} 0 R]`;
    }
    const cs = add(`<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}\nendstream`);
    kids.push(add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources ${resources} /Contents ${cs} 0 R${annots} >>`));
  }
  objs[0] = "<< /Type /Catalog /Pages 2 0 R >>";
  objs[1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count ${kids.length} >>`;

  const parts: Buffer[] = [Buffer.from("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n", "latin1")];
  let len = parts[0].length;
  const offsets = objs.map((o, i) => {
    const at = len;
    const b = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`, "latin1"), typeof o === "string" ? Buffer.from(o, "latin1") : o, Buffer.from("\nendobj\n", "latin1")]);
    parts.push(b);
    len += b.length;
    return at;
  });
  parts.push(Buffer.from(`xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${len}\n%%EOF\n`, "latin1"));
  return Buffer.concat(parts);
}

/** A printed digital invoice whose arithmetic adds up. */
export const DIGITAL_INVOICE: PageSpec = {
  text: [
    "Acme Test Supplies Ltd", "INVOICE", "Invoice No: TEST-1001", "Invoice Date: 2026-10-14", "Bill To: Example Customer Co",
    "Description   Qty   Unit Price   Amount", "Widget A   2   10.00   20.00", "Widget B   1   5.50   5.50",
    "Subtotal: USD 25.50", "Tax: USD 2.55", "Total Due: USD 28.05", "Synthetic test document. Not a real invoice.",
  ],
};

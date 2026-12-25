// Turns a JPG or PNG photo of a bill into a one-page PDF, so storage, preview, quality checks and extraction handle it
// like any scan. Web APIs only: the browser converts before a direct upload, the server for API and email uploads.

/** A4/Letter long side in points: assumes the bill fills the photo, which is what the quality check's DPI is based on. */
const LONG_SIDE = 792;
const MAX_PIXELS = 60_000_000; // above current phone cameras (~50 MP); bounds the memory a small crafted file can ask for

type Image = { width: number; height: number; rotate: number; dict: string; data: Uint8Array };

const latin1 = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const isJpeg = (b: Uint8Array) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
const isPng = (b: Uint8Array) => [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((v, i) => b[i] === v);
/** By content, never by name or MIME type. */
export const isPhoto = (b: Uint8Array) => isJpeg(b) || isPng(b);
export const photoPdfName = (name: string) => name.replace(/\.(jpe?g|png)$/i, "") + ".pdf";

const UNREADABLE = "This image is damaged or in a format we can't read. Save it as a normal JPG and try again.";
const bad = () => new Error(UNREADABLE);

function checkSize(width: number, height: number) {
  if (!width || !height) throw bad();
  if (width * height > MAX_PIXELS) throw new Error("This image is too large. Save a smaller copy and try again.");
}

/** Clockwise turn from the EXIF orientation tag: phones store the sensor's pixels and note how the phone was held. */
function exifRotation(b: Uint8Array): number {
  if (String.fromCharCode(...b.subarray(0, 6)) !== "Exif\0\0") return 0;
  const v = new DataView(b.buffer, b.byteOffset + 6, b.byteLength - 6);
  try {
    const le = v.getUint16(0) === 0x4949;
    const ifd = v.getUint32(4, le);
    for (let i = 0, n = v.getUint16(ifd, le); i < n; i++) {
      const at = ifd + 2 + i * 12;
      if (v.getUint16(at, le) === 0x0112) return { 3: 180, 6: 90, 8: 270 }[v.getUint16(at + 8, le)] ?? 0; // mirrored values: no camera writes them
    }
  } catch { /* malformed EXIF: show the pixels as stored */ }
  return 0;
}

function jpeg(b: Uint8Array): Image {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let rotate = 0;
  for (let p = 2; p + 9 < b.length; ) {
    if (b[p] !== 0xff) throw bad();
    const marker = b[p + 1];
    if (marker === 0xff) { p++; continue; } // fill byte
    const len = v.getUint16(p + 2);
    if (len < 2) throw bad();
    if (marker === 0xe1 && !rotate) rotate = exifRotation(b.subarray(p + 4, p + 2 + len));
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      const height = v.getUint16(p + 5), width = v.getUint16(p + 7), parts = b[p + 9];
      if (b[p + 4] !== 8 || (parts !== 1 && parts !== 3)) throw bad(); // CMYK is for print shops, not cameras
      return { width, height, rotate, data: b, dict: `/ColorSpace /${parts === 1 ? "DeviceGray" : "DeviceRGB"} /BitsPerComponent 8 /Filter /DCTDecode` };
    }
    p += 2 + len;
  }
  throw bad();
}

/** Runs bytes through a (de)compression stream, stopping once more than `max` bytes came out. */
async function pump(data: Uint8Array, t: CompressionStream | DecompressionStream, max = Infinity) {
  const reader = new Blob([data as BlobPart]).stream().pipeThrough(t as ReadableWritablePair<Uint8Array, Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (let r; !(r = await reader.read()).done; ) {
    if ((size += r.value.length) > max) { await reader.cancel(); throw bad(); }
    chunks.push(r.value);
  }
  return join(chunks);
}

function join(parts: Uint8Array[]) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

async function png(b: Uint8Array): Promise<Image> {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const width = v.getUint32(16), height = v.getUint32(20), depth = b[24], color = b[25];
  checkSize(width, height);
  const idat: Uint8Array[] = [];
  let palette: Uint8Array | null = null;
  for (let p = 8; p + 12 <= b.length; ) {
    const len = v.getUint32(p), type = String.fromCharCode(...b.subarray(p + 4, p + 8));
    if (p + 12 + len > b.length) throw bad();
    if (type === "IDAT") idat.push(b.subarray(p + 8, p + 8 + len));
    if (type === "PLTE") palette = b.subarray(p + 8, p + 8 + len);
    p += 12 + len;
  }
  const alpha = color === 4 || color === 6;
  if (!idat.length || b[28] !== 0 || ![0, 2, 3, 4, 6].includes(color) || (alpha && depth !== 8) || (color === 3 && !palette)) throw bad(); // b[28]: interlaced
  const channels = color === 2 || color === 6 ? 3 : 1;
  const params = (bits: number) => `/BitsPerComponent ${bits} /Filter /FlateDecode /DecodeParms << /Predictor 15 /Colors ${channels} /BitsPerComponent ${bits} /Columns ${width} >>`;
  const device = channels === 3 ? "/DeviceRGB" : "/DeviceGray";
  if (!alpha) {
    // PDF reads PNG's own compressed rows as they are.
    const space = color === 3 ? `[/Indexed /DeviceRGB ${palette!.length / 3 - 1} <${Array.from(palette!, (x) => x.toString(16).padStart(2, "0")).join("")}>]` : device;
    return { width, height, rotate: 0, data: join(idat), dict: `/ColorSpace ${space} ${params(depth)}` };
  }
  // PDF has no interleaved alpha (every screenshot has one): undo PNG's row filters and flatten onto white paper.
  const bpp = channels + 1, stride = width * bpp;
  const raw = await pump(join(idat), new DecompressionStream("deflate"), height * (stride + 1)).catch(() => { throw bad(); });
  if (raw.length !== height * (stride + 1)) throw bad();
  const out = new Uint8Array(height * (width * channels + 1)); // each row starts with filter type 0
  let up = new Uint8Array(stride);
  for (let y = 0, o = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)], row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? row[i - bpp] : 0, c = i >= bpp ? up[i - bpp] : 0, u = up[i];
      if (filter === 1) row[i] += a;
      else if (filter === 2) row[i] += u;
      else if (filter === 3) row[i] += (a + u) >> 1;
      else if (filter === 4) {
        const pa = Math.abs(u - c), pb = Math.abs(a - c), pc = Math.abs(a + u - 2 * c);
        row[i] += pa <= pb && pa <= pc ? a : pb <= pc ? u : c;
      }
    }
    o++;
    for (let x = 0; x < stride; x += bpp) {
      const opacity = row[x + channels];
      for (let k = 0; k < channels; k++) out[o++] = Math.round((row[x + k] * opacity + 255 * (255 - opacity)) / 255);
    }
    up = row;
  }
  return { width, height, rotate: 0, data: await pump(out, new CompressionStream("deflate")), dict: `/ColorSpace ${device} ${params(8)}` };
}

/** Long side kept by shrinkPhoto: about 200 DPI on the page below, well above the quality check's 120. */
const SHRUNK_SIDE = 2400;

/** Browser only: the photo re-saved smaller as a JPEG, EXIF rotation applied. The original when that isn't smaller or can't be done. */
export async function shrinkPhoto(file: Blob): Promise<Blob> {
  try {
    const img = await createImageBitmap(file);
    const scale = Math.min(1, SHRUNK_SIDE / Math.max(img.width, img.height));
    const canvas = new OffscreenCanvas(Math.round(img.width * scale), Math.round(img.height * scale));
    const g = canvas.getContext("2d")!;
    g.fillStyle = "#fff"; // JPEG has no transparency: screenshots go onto white paper
    g.fillRect(0, 0, canvas.width, canvas.height);
    g.imageSmoothingQuality = "high";
    g.drawImage(img, 0, 0, canvas.width, canvas.height);
    img.close();
    const small = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.85 });
    return small.size < file.size ? small : file;
  } catch {
    return file;
  }
}

/** The photo as a one-page PDF. Throws an Error whose message is safe to show the customer. Same bytes in, same bytes out. */
export async function photoToPdf(bytes: Uint8Array): Promise<Uint8Array> {
  const img = await Promise.resolve().then(() => (isJpeg(bytes) ? jpeg(bytes) : isPng(bytes) ? png(bytes) : Promise.reject(bad())))
    .catch((e) => { throw e instanceof RangeError ? bad() : e; }); // a read past the end of a cut-off file
  checkSize(img.width, img.height);
  const scale = LONG_SIDE / Math.max(img.width, img.height);
  const w = (img.width * scale).toFixed(2), h = (img.height * scale).toFixed(2);
  const draw = `q ${w} 0 0 ${h} 0 0 cm /Im Do Q`;
  const objects: Uint8Array[][] = [
    [latin1("<< /Type /Catalog /Pages 2 0 R >>")],
    [latin1("<< /Type /Pages /Kids [3 0 R] /Count 1 >>")],
    [latin1(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Rotate ${img.rotate} /Resources << /XObject << /Im 4 0 R >> >> /Contents 5 0 R >>`)],
    [latin1(`<< /Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} ${img.dict} /Length ${img.data.length} >>\nstream\n`), img.data, latin1("\nendstream")],
    [latin1(`<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`)],
  ];
  const parts: Uint8Array[] = [latin1("%PDF-1.5\n")];
  let at = parts[0].length;
  const offsets = objects.map((o, i) => {
    const start = at;
    for (const p of [latin1(`${i + 1} 0 obj\n`), ...o, latin1("\nendobj\n")]) { parts.push(p); at += p.length; }
    return start;
  });
  parts.push(latin1(`xref\n0 6\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${at}\n%%EOF\n`));
  return join(parts);
}

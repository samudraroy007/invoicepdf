// Deterministic, pre-extraction PDF quality checks. No AI calls and no external services: only what pdf.js
// reports (text layer, annotations, image size and placement) plus simple statistics on decoded page images.
// These are screening heuristics, not guarantees: they catch clear cases and stay quiet when unsure.
import { getDocumentProxy, getResolvedPDFJS } from "unpdf";
import type { Quality, QualityWarning } from "./quality-messages.ts";

type Pdf = Awaited<ReturnType<typeof getDocumentProxy>>;
type Page = Awaited<ReturnType<Pdf["getPage"]>>;
type Matrix = [number, number, number, number, number, number];

export const MIN_TEXT_CHARS = 20; // fewer non-space characters than this = no usable text layer
export const LOW_DPI = 120; // below: warn
export const UNREADABLE_DPI = 50; // below on every page: reject (10 pt text is ~7 px tall)
export const LOW_CONTRAST = 100; // paper-to-ink gray difference below: warn (good scans are ~200)
export const BLANK_CONTRAST = 30; // below: page is blank
export const BLURRY_EDGE_INCHES = 0.02; // sharpest edges wider than this (~0.5 mm): warn
export const SKEW_DEGREES = 1.5;
export const PIXEL_PAGES = 10; // decode and measure images on at most this many pages

export type PageReport = {
  page: number;
  content: "text" | "scan" | "vector" | "empty";
  textChars: number;
  inkAnnotations: number;
  dpi?: number;
  contrast?: number;
  edgeInches?: number;
  skewDeg?: number;
  sideways?: boolean;
  blank?: boolean;
};

const mul = (m: Matrix, c: Matrix): Matrix => [
  m[0] * c[0] + m[1] * c[2], m[0] * c[1] + m[1] * c[3],
  m[2] * c[0] + m[3] * c[2], m[2] * c[1] + m[3] * c[3],
  m[4] * c[0] + m[5] * c[2] + c[4], m[4] * c[1] + m[5] * c[3] + c[5],
];

type Img = { width: number; height: number; kind?: number; data?: Uint8Array | Uint8ClampedArray };

/** Converts pdf.js decoded image data to 8-bit gray. kind 1 = 1 bit/pixel (1 = white), 2 = RGB, 3 = RGBA. */
export function toGray(img: Img): Uint8Array | null {
  const { width: w, height: h, kind, data } = img;
  if (!data || !w || !h) return null;
  const out = new Uint8Array(w * h);
  if (kind === 1) {
    const stride = Math.ceil(w / 8);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) out[y * w + x] = data[y * stride + (x >> 3)] & (128 >> (x & 7)) ? 255 : 0;
  } else if (kind === 2 || kind === 3) {
    const n = kind === 2 ? 3 : 4;
    for (let i = 0; i < w * h; i++) out[i] = (data[i * n] * 299 + data[i * n + 1] * 587 + data[i * n + 2] * 114) / 1000;
  } else if (data.length === w * h) out.set(data);
  else return null;
  return out;
}

const percentile = (hist: Uint32Array, total: number, p: number) => {
  let acc = 0;
  for (let v = 0; v < hist.length; v++) if ((acc += hist[v]) >= total * p) return v;
  return hist.length - 1;
};

/** Dark areas reaching the picture's edge are the table around a photographed page, not writing: counted as ink, they swamp the text lines. */
function clearBorderDark(dark: Uint8Array, w: number) {
  const todo: number[] = [];
  const take = (i: number) => { if (dark[i]) { dark[i] = 0; todo.push(i); } };
  for (let x = 0; x < w; x++) { take(x); take(dark.length - w + x); }
  for (let i = 0; i < dark.length; i += w) { take(i); take(i + w - 1); }
  for (let i = todo.pop(); i !== undefined; i = todo.pop()) {
    if (i % w > 0) take(i - 1);
    if (i % w < w - 1) take(i + 1);
    if (i >= w) take(i - w);
    if (i + w < dark.length) take(i + w);
  }
}

/**
 * Image statistics for one scanned page. `dpi` converts pixel blur to physical size.
 * `rot90` is true when the page displays the image turned a quarter turn, so its rows are columns on screen.
 */
export function measureScan(gray: Uint8Array, w: number, h: number, dpi: number, rot90 = false) {
  // Contrast: paper is the median (paper dominates a page); ink is the darkest 0.2%.
  const hist = new Uint32Array(256);
  for (let i = 0; i < gray.length; i++) hist[gray[i]]++;
  const paper = percentile(hist, gray.length, 0.5);
  const inkLevel = percentile(hist, gray.length, 0.002);
  const contrast = paper - inkLevel;
  if (contrast < BLANK_CONTRAST) return { contrast, blank: true };
  const threshold = paper - contrast / 2;

  // Downsample (block minimum keeps thin strokes) for orientation checks; collect ink points.
  const step = Math.max(1, Math.ceil(Math.max(w, h) / 900));
  const sw = Math.floor(w / step), sh = Math.floor(h / step);
  const dark = new Uint8Array(sw * sh);
  for (let y = 0; y < sh; y++)
    for (let x = 0; x < sw; x++) {
      let min = 255;
      for (let dy = 0; dy < step; dy++) for (let dx = 0; dx < step; dx++) min = Math.min(min, gray[(y * step + dy) * w + x * step + dx]);
      if (min < threshold) dark[y * sw + x] = 1;
    }
  clearBorderDark(dark, sw);
  const xs: number[] = [], ys: number[] = [];
  let cx = 0, cy = 0;
  for (let i = 0; i < dark.length; i++)
    if (dark[i]) {
      const x = i % sw, y = (i - x) / sw;
      xs.push(x);
      ys.push(y);
      cx += x;
      cy += y;
    }
  if (xs.length < 200) return { contrast, blank: xs.length < 20 };

  // Sharpness: the steepest edges in a native-resolution crop around the ink. A sharp scan has edges that
  // jump from paper to ink within a pixel or two; blur spreads them out.
  const size = 600;
  const x0 = Math.max(0, Math.min(w - size, Math.round((cx / xs.length) * step - size / 2)));
  const y0 = Math.max(0, Math.min(h - size, Math.round((cy / ys.length) * step - size / 2)));
  const grads = new Uint32Array(256);
  let n = 0;
  for (let y = y0; y < Math.min(h - 1, y0 + size); y++)
    for (let x = x0; x < Math.min(w - 1, x0 + size); x++) {
      const v = gray[y * w + x];
      grads[Math.abs(v - gray[y * w + x + 1])]++;
      grads[Math.abs(v - gray[(y + 1) * w + x])]++;
      n += 2;
    }
  const steepest = Math.max(1, percentile(grads, n, 0.995));
  const edgeInches = Math.max(1, contrast / steepest) / dpi;

  // Orientation: text lines make the ink's projection onto the line-perpendicular axis very peaky.
  // Score each angle by the sum of squared histogram bins; compare rows (horizontal text) with columns.
  const stride = Math.max(1, Math.floor(xs.length / 60000));
  const score = (deg: number, columns: boolean) => {
    const r = (deg * Math.PI) / 180, s = Math.sin(r), c = Math.cos(r);
    const bins = new Map<number, number>();
    let total = 0;
    for (let i = 0; i < xs.length; i += stride) {
      const b = Math.round(columns ? xs[i] * c + ys[i] * s : ys[i] * c - xs[i] * s);
      bins.set(b, (bins.get(b) ?? 0) + 1);
      total++;
    }
    let sum = 0;
    for (const v of bins.values()) sum += v * v;
    return sum / (total * total);
  };
  const best = (columns: boolean) => {
    let top = { deg: 0, s: score(0, columns) };
    const flat = top.s;
    for (let deg = -15; deg <= 15; deg += 0.5) {
      const s = score(deg, columns);
      if (s > top.s) top = { deg, s };
    }
    return { ...top, flat };
  };
  let rows = best(false), cols = best(true);
  if (rot90) [rows, cols] = [cols, rows];
  const sideways = cols.s > rows.s * 1.4;
  const skewDeg = !sideways && Math.abs(rows.deg) >= SKEW_DEGREES && rows.s > rows.flat * 1.1 ? Math.abs(rows.deg) : 0;
  return { contrast, blank: false, edgeInches, skewDeg, sideways };
}

/** Walks the operator list to find the largest image painted on the page and how many vector paths it has. */
async function pageContent(page: Page, OPS: Record<string, number>) {
  const ops = await page.getOperatorList();
  const [x0, y0, x1, y1] = page.view;
  const pageArea = Math.abs((x1 - x0) * (y1 - y0)) || 1;
  let ctm: Matrix = [1, 0, 0, 1, 0, 0];
  const stack: Matrix[] = [];
  let inAnnotation = 0, paths = 0;
  type Found = { img: Img | string | null; w: number; h: number; dpi: number; coverage: number; rotation: number };
  let largest: Found | null = null;

  // `img` is decoded data, an object id to fetch once the walk is done, or null (size only).
  const consider = (w: number, h: number, img: Found["img"]) => {
    const dw = Math.hypot(ctm[0], ctm[1]), dh = Math.hypot(ctm[2], ctm[3]);
    const coverage = Math.min(1, (dw * dh) / pageArea);
    if (!largest || coverage > largest.coverage) {
      const dpi = Math.min(w / (dw / 72), h / (dh / 72));
      largest = { img, w, h, dpi, coverage, rotation: (Math.atan2(ctm[1], ctm[0]) * 180) / Math.PI };
    }
  };

  for (let i = 0; i < ops.fnArray.length; i++) {
    const fn = ops.fnArray[i], args = ops.argsArray[i];
    if (fn === OPS.save) stack.push(ctm);
    else if (fn === OPS.restore) ctm = stack.pop() ?? ctm;
    else if (fn === OPS.transform) ctm = mul(args as Matrix, ctm);
    else if (fn === OPS.paintFormXObjectBegin) {
      stack.push(ctm);
      if (args?.[0]) ctm = mul(args[0] as Matrix, ctm);
    }
    else if (fn === OPS.paintFormXObjectEnd) ctm = stack.pop() ?? ctm;
    else if (fn === OPS.beginAnnotation) inAnnotation++;
    else if (fn === OPS.endAnnotation) inAnnotation--;
    else if (inAnnotation) continue;
    else if (fn === OPS.constructPath) paths++;
    else if (fn === OPS.paintImageXObject || fn === OPS.paintImageXObjectRepeat) {
      const [id, w, h] = args as [string, number, number];
      consider(w, h, id);
    } else if (fn === OPS.paintInlineImageXObject) {
      const img = args[0] as Img;
      consider(img.width, img.height, img);
    } else if (fn === OPS.paintImageMaskXObject) {
      const img = args[0] as Img;
      consider(img.width, img.height, null); // stencil mask: size only
    }
  }
  const found = largest as Found | null;
  if (found && typeof found.img === "string") {
    // Decoded image data arrives asynchronously after the operator list; give up after a few seconds.
    const id = found.img;
    const store = id.startsWith("g_") ? page.commonObjs : page.objs;
    found.img = await Promise.race([
      new Promise<Img>((resolve) => store.get(id, resolve)),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000)),
    ]);
  }
  return { largest: found as (Found & { img: Img | null }) | null, paths };
}

export async function inspectPage(page: Page, OPS: Record<string, number>, measurePixels: boolean): Promise<PageReport> {
  const text = await page.getTextContent();
  const textChars = text.items.reduce((n, it) => n + ("str" in it ? it.str.replace(/\s/g, "").length : 0), 0);
  const inkAnnotations = (await page.getAnnotations()).filter((a) => a.subtype === "Ink").length;
  const report: PageReport = { page: page.pageNumber, content: "empty", textChars, inkAnnotations };
  // Pages with a real text layer are read from that text; their images (logos, letterheads) are not scans.
  if (textChars >= MIN_TEXT_CHARS) return { ...report, content: "text" };
  if (!measurePixels) return { ...report, content: "scan" }; // beyond the pixel budget: assume a scan, unchecked

  const { largest, paths } = await pageContent(page, OPS);
  if (largest && largest.coverage >= 0.4) {
    report.content = "scan";
    report.dpi = Math.round(largest.dpi);
    const gray = largest.img ? toGray(largest.img) : null;
    if (gray) {
      const rot = (((Math.round(largest.rotation / 90) * 90 + page.rotate) % 180) + 180) % 180;
      Object.assign(report, measureScan(gray, largest.img!.width, largest.img!.height, largest.dpi, rot === 90));
    }
  } else if (paths >= 30 || largest) report.content = "vector"; // drawn content without a text layer (e.g. outlined fonts)
  return report;
}

/**
 * Classifies a PDF and lists quality warnings, or returns a reason to reject it.
 * `textOnly` is true when only the regex extractor is available, which cannot read scanned pages.
 */
export async function assessQuality(pdf: Pdf, textOnly: boolean): Promise<{ quality: Quality } | { error: string }> {
  const { OPS } = await getResolvedPDFJS();
  const pages: PageReport[] = [];
  let measured = 0;
  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p);
    const r = await inspectPage(page, OPS as unknown as Record<string, number>, measured < PIXEL_PAGES);
    if (r.content !== "text") measured++;
    pages.push(r);
    page.cleanup();
  }

  const nums = (f: (r: PageReport) => boolean | undefined) => pages.filter(f).map((r) => r.page);
  const blank = nums((r) => r.content === "empty" || !!r.blank);
  const usable = pages.filter((r) => !blank.includes(r.page));
  if (!usable.length) return { error: "PDF pages are blank or have no readable content" };
  const scans = usable.filter((r) => r.content !== "text");
  const tooLow = scans.filter((r) => r.dpi !== undefined && r.dpi < UNREADABLE_DPI);
  if (scans.length === usable.length && tooLow.length === scans.length)
    return { error: `Scanned at about ${Math.min(...tooLow.map((r) => r.dpi!))} DPI, too low to read. Rescan at 200 DPI or higher` };
  if (textOnly && scans.length === usable.length)
    return { error: "Scanned PDF (no text layer). Reading scanned invoices needs AI extraction, which isn't set up on this server" };

  const warnings: QualityWarning[] = [];
  const warn = (code: QualityWarning["code"], message: string, pageNums: number[], level: QualityWarning["level"] = "warning") =>
    pageNums.length && warnings.push({ code, level, message, pages: pageNums });

  const lowRes = scans.filter((r) => r.dpi !== undefined && r.dpi < LOW_DPI);
  warn("low_resolution", `Low resolution: about ${Math.min(...lowRes.map((r) => r.dpi!))} DPI (200 DPI or more recommended)`, lowRes.map((r) => r.page));
  warn("low_contrast", "Faint or low-contrast scan", nums((r) => !blank.includes(r.page) && r.contrast !== undefined && r.contrast < LOW_CONTRAST));
  warn("blurry", "Text edges look blurred", nums((r) => r.edgeInches !== undefined && r.edgeInches > BLURRY_EDGE_INCHES));
  const skewed = usable.filter((r) => r.skewDeg);
  warn("skewed", `Page content is tilted by about ${Math.max(...skewed.map((r) => r.skewDeg!))}°`, skewed.map((r) => r.page));
  warn("sideways", "Page appears to be sideways", nums((r) => r.sideways));
  warn("handwriting", "Handwritten pen marks (ink annotations) found", nums((r) => r.inkAnnotations > 0));
  if (textOnly) warn("text_only_mode", "These pages are scanned; without AI extraction, values on them won't be read", scans.map((r) => r.page));

  warn("scanned", "Scanned pages: values are read from page images. Handwritten values are not reliably supported", scans.map((r) => r.page), "note");
  warn("blank_pages", "Blank pages", blank, "note");
  const unchecked = nums((r) => r.content === "scan" && r.dpi === undefined);
  warn("partial_check", `Image quality was checked on the first ${PIXEL_PAGES} scanned pages only`, unchecked, "note");

  const kind = scans.length === 0 ? "digital" : scans.length === usable.length ? "scanned" : "mixed";
  return { quality: { kind, scannedPages: scans.map((r) => r.page), warnings, acknowledgedAt: null } };
}

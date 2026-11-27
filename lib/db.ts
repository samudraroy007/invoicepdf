import fs from "node:fs";
import path from "node:path";

// PDF files in a local folder. Document and export metadata lives behind lib/repo.
// shortcut: local folder, fine for one server process; move to object storage before multi-instance hosting.
const DATA_DIR = process.env.DATA_DIR ?? path.join(process.cwd(), "data");
const UPLOADS = path.join(DATA_DIR, "uploads");

const ID_RE = /^[0-9a-f-]{36}$/;
export const isId = (id: string) => ID_RE.test(id);

// Files are named by generated UUID only, never by user input, so no path traversal.
export function pdfPath(id: string) {
  if (!isId(id)) throw new Error("bad id");
  return path.join(UPLOADS, `${id}.pdf`);
}

export function savePdf(id: string, buf: Buffer) {
  fs.mkdirSync(UPLOADS, { recursive: true });
  fs.writeFileSync(pdfPath(id), buf);
}

export function deletePdf(id: string) {
  fs.rmSync(pdfPath(id), { force: true });
}

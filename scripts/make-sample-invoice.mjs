// Writes a synthetic (fake) invoice PDF for testing: node scripts/make-sample-invoice.mjs [out.pdf]
import fs from "node:fs";

const lines = [
  [50, 790, 18, "Northwind Office Supply LLC"],
  [50, 772, 10, "120 Market Street, Austin, TX 78701"],
  [50, 758, 10, "Tax ID: 74-1234567"],
  [400, 790, 18, "INVOICE"],
  [400, 770, 10, "Invoice No: INV-2026-0142"],
  [400, 756, 10, "Invoice Date: 2026-10-14"],
  [400, 742, 10, "Due Date: 2026-11-13"],
  [400, 728, 10, "PO Number: PO-8831"],
  [50, 710, 11, "Bill To: Harbor Street Bakery"],
  [50, 696, 10, "45 Harbor St, Portland, ME 04101"],
  [50, 660, 10, "Description                      Qty     Unit Price     Amount"],
  [50, 642, 10, "Copy paper A4 (box)                10          42.50     425.00"],
  [50, 626, 10, "Toner cartridge TN-760              3          89.00     267.00"],
  [50, 610, 10, "Desk organizer                      4          12.25      49.00"],
  [330, 570, 10, "Subtotal:      USD 741.00"],
  [330, 554, 10, "Tax (8.25%):   USD 61.13"],
  [330, 538, 11, "Total Due:     USD 802.13"],
  [50, 500, 9, "Payment terms: Net 30. Bank: First Texas Bank, Acct 000123456789"],
  [50, 486, 9, "Synthetic sample document for testing. Not a real invoice."],
];

const esc = (s) => s.replace(/[\\()]/g, (c) => "\\" + c);
const stream = lines.map(([x, y, size, t]) => `BT /F1 ${size} Tf ${x} ${y} Td (${esc(t)}) Tj ET`).join("\n");
const objects = [
  "<< /Type /Catalog /Pages 2 0 R >>",
  "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
  "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
  "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
];

let pdf = "%PDF-1.4\n";
const offsets = objects.map((body, i) => {
  const at = Buffer.byteLength(pdf);
  pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  return at;
});
const xref = Buffer.byteLength(pdf);
pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
pdf += offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("");
pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;

const out = process.argv[2] ?? "samples/sample-invoice.pdf";
fs.mkdirSync(out.replace(/[/\\][^/\\]*$/, "") || ".", { recursive: true });
fs.writeFileSync(out, pdf);
console.log("wrote", out);

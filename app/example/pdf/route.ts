import fs from "node:fs";

export const dynamic = "force-static"; // read once, at build

/** The fixed sample behind the home page example. Reads nothing from the request. */
export function GET() {
  return new Response(new Uint8Array(fs.readFileSync("samples/sample-invoice.pdf")), {
    headers: { "Content-Type": "application/pdf", "Content-Disposition": 'inline; filename="sample-invoice.pdf"' },
  });
}

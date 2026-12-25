import { EXAMPLE } from "@/lib/example";
import { buildXlsx } from "@/lib/export";

export const dynamic = "force-static"; // made once, at build

/** The home page example as an Excel file, from saved data. Reads nothing from the request. */
export async function GET() {
  return new Response(new Uint8Array(await buildXlsx([EXAMPLE])), {
    headers: { "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "Content-Disposition": 'attachment; filename="example-invoice.xlsx"' },
  });
}

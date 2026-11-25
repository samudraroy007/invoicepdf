import type { Metadata } from "next";
import { Cleaner } from "@/components/Cleaner";
import { CLEANER_MAX_MB, MAX_COLS, MAX_ROWS, MAX_SHEETS } from "@/lib/cleaner/parse";

export const metadata: Metadata = { title: "Spreadsheet Cleaner" };

export default function CleanerPage() {
  return <Cleaner limits={{ maxMb: CLEANER_MAX_MB, maxRows: MAX_ROWS, maxCols: MAX_COLS, maxSheets: MAX_SHEETS }} />;
}

// All times in UTC, like billing and usage periods in the main app.
export const when = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }) + " UTC" : "-";
export const day = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleDateString("en-GB", { dateStyle: "medium", timeZone: "UTC" }) : "-";
/** One search param as a string ("" when missing or repeated). */
export const param = (v: string | string[] | undefined) => (typeof v === "string" ? v : "");

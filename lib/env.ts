// Production configuration check, run once at server start (instrumentation.ts). Messages name variables, never values.
import { SUPABASE_KEY, SUPABASE_URL } from "./supabase/config.ts";

/** DATA_STORE when unset: the local JSON store in development and tests only. In production "" makes selectRepo/selectFiles throw. */
export const defaultStore = () => (process.env.NODE_ENV === "production" ? "" : "json");

type Settings = { dataStore?: string; serviceKey?: string; workerSecret?: string; siteUrl?: string; supabaseUrl: string; supabaseKey: string };

// NEXT_PUBLIC_ values are read the way the app reads them (inlined at build), so the check sees what the app will use.
const current = (): Settings => ({
  dataStore: process.env.DATA_STORE,
  serviceKey: process.env.SUPABASE_SERVICE_ROLE_KEY,
  workerSecret: process.env.EXTRACTION_WORKER_SECRET,
  siteUrl: process.env.NEXT_PUBLIC_SITE_URL,
  supabaseUrl: SUPABASE_URL,
  supabaseKey: SUPABASE_KEY,
});

/** What is missing or unsafe for production; empty when the server may start. */
export function productionConfigProblems(s: Settings = current()): string[] {
  const problems: string[] = [];
  if (s.dataStore !== "supabase" && s.dataStore !== "json")
    problems.push('DATA_STORE must be set to "supabase" (or explicitly "json"); production never defaults to the local JSON store.');
  if (s.dataStore === "supabase" && !s.serviceKey?.trim()) problems.push("SUPABASE_SERVICE_ROLE_KEY is not set.");
  // Without it no worker can be triggered, so every upload would wait in the queue forever.
  if (s.dataStore === "supabase" && (s.workerSecret?.trim().length ?? 0) < 32) problems.push("EXTRACTION_WORKER_SECRET must be set (at least 32 characters).");
  if (!s.supabaseUrl || !s.supabaseKey) problems.push("NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY must be set before `next build`.");
  // Without it, email links are built from the request's Host header, which a client controls.
  if (!isHttpsUrl(s.siteUrl)) problems.push("NEXT_PUBLIC_SITE_URL must be the site's https origin, set before `next build`.");
  return problems;
}

/** https, or http on localhost for a local production run (`next start`). */
export function isHttpsUrl(v?: string) {
  try {
    const u = new URL(v ?? "");
    return u.protocol === "https:" || (u.protocol === "http:" && ["localhost", "127.0.0.1"].includes(u.hostname));
  } catch {
    return false;
  }
}

/** Throws (stopping the server) when production configuration is incomplete. Development and tests are unaffected. */
export function assertProductionConfig() {
  if (process.env.NODE_ENV !== "production") return;
  const problems = productionConfigProblems();
  if (problems.length) throw new Error(`Production configuration is incomplete:\n- ${problems.join("\n- ")}`);
  if (process.env.GEMINI_API_KEY && process.env.GEMINI_PAID_TIER !== "true")
    console.warn("[config] GEMINI_API_KEY is set but GEMINI_PAID_TIER is not \"true\": Gemini is off, because its free tier may train on customer invoices. Enable billing on the Google project, then set GEMINI_PAID_TIER=true.");
}

/**
 * productionConfigProblems plus what the Netlify worker and dispatcher need. They run outside Next.js, where
 * instrumentation.ts never runs, so each checks this itself on every invocation. Names variables, never values.
 */
export function workerConfigProblems(s: Settings = current()): string[] {
  const problems = productionConfigProblems(s);
  if (s.dataStore !== "supabase") problems.push('DATA_STORE must be "supabase": extraction workers run only on the durable queue.');
  return problems;
}

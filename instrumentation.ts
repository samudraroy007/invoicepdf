// Runs once when a server instance starts, before it handles requests (Next.js instrumentation).
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") (await import("./lib/env")).assertProductionConfig();
}

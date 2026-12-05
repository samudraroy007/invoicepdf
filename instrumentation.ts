// Runs once when a server instance starts, before it handles requests (Next.js instrumentation).
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { assertProductionConfig, defaultStore } = await import("./lib/env");
  assertProductionConfig();
  // The local JSON store has no scheduled function, so this process runs the retention sweep itself. With Supabase the
  // Netlify dispatcher runs it every 5 minutes (netlify/dispatch.ts).
  if ((process.env.DATA_STORE || defaultStore()) === "json") {
    const { sweepExpired } = await import("./lib/sweep");
    const run = () => sweepExpired().catch(() => console.error("[retention] sweep failed"));
    void run();
    setInterval(run, 5 * 60_000).unref();
  }
}

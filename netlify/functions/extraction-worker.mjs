// Netlify Background Function. Its code is netlify/worker.ts, pre-bundled into netlify/build by `npm run build:functions`
// (scripts/build-functions.mjs): Netlify's bundler can't apply the "react-server" condition that server-only needs.
// `config` stays here, unbundled, because Netlify reads it statically from this file.
export { default } from "../build/extraction-worker.mjs";

export const config = {
  background: true,
  path: "/worker/extraction", // WORKER_PATH in lib/dispatch.ts; with a custom path the /.netlify/functions/ URL is off
  method: "POST", // triggerWorkers only POSTs; the handler also rejects anything else with 401
  // Per-client-IP cap on invocations (code-based rules work on every plan, but only per IP). Doesn't stop a caller
  // that rotates IPs; see docs/netlify.md.
  rateLimit: { windowLimit: 30, windowSize: 60, aggregateBy: ["ip", "domain"] },
};

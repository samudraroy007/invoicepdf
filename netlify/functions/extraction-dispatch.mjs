// Netlify Scheduled Function: netlify/dispatch.ts, pre-bundled by `npm run build:functions` (see extraction-worker.mjs).
// Scheduled functions run only on published production deploys and have no public URL there.
export { default } from "../build/extraction-dispatch.mjs";

export const config = { schedule: "*/5 * * * *" }; // UTC

import type { NextConfig } from "next";

// The admin hub is its own Vercel site (admin-hub/). ADMIN_HUB_URL (e.g. https://invoicepdf-admin.vercel.app) makes
// <this site>/admin-hub open it. Read at build time: change it, then redeploy. Only https URLs; unset = no link.
const hubUrl = process.env.ADMIN_HUB_URL?.trim().replace(/\/+$/, "") ?? "";
const adminHub = /^https:\/\/[^/\s]+$/.test(hubUrl) ? hubUrl : null;

// The Content-Security-Policy needs a fresh nonce per request, so proxy.ts sets it.
const securityHeaders = [
  { key: "X-Frame-Options", value: "SAMEORIGIN" }, // the review page frames its own PDF
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Strict-Transport-Security", value: "max-age=63072000" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
  { key: "Cross-Origin-Opener-Policy", value: "same-origin-allow-popups" }, // Razorpay opens bank pages in a popup
];

const nextConfig: NextConfig = {
  poweredByHeader: false,
  // The tracer follows path.join(process.cwd(), "data") into the local store; keep private files out of every route's
  // server trace (and so out of standalone / Netlify output). Keys match with `contains`, so "*" is every route.
  outputFileTracingExcludes: { "*": ["./data/**", "./backups/**", "./**/.env*"] },
  // The dashboard moved under /app; keep old bookmarks working.
  redirects() {
    return [
      { source: "/dashboard", destination: "/app", permanent: false },
      { source: "/documents", destination: "/app/documents", permanent: false },
      { source: "/documents/:id", destination: "/app/documents/:id", permanent: false },
      { source: "/exports", destination: "/app/exports", permanent: false },
      ...(adminHub ? [{ source: "/admin-hub", destination: `${adminHub}/admin/login`, permanent: false }] : []),
    ];
  },
  // Per-user responses must never be stored by a CDN or shared cache, even if a route forgets its own header.
  headers() {
    const noStore = [{ key: "Cache-Control", value: "private, no-store" }];
    return Promise.resolve([
      { source: "/:path*", headers: securityHeaders },
      { source: "/app/:path*", headers: noStore },
      { source: "/app", headers: noStore },
      { source: "/api/:path*", headers: noStore },
    ]);
  },
  // Going back to a page seen in the last 30 seconds is instant. Every change in the app calls router.refresh(), which clears this.
  experimental: { staleTimes: { dynamic: 30 } },
  // Every page reads per-request local data, so Cache Components (default on) stays off.
  turbopack: {
    // unzipper (inside exceljs) can read from Amazon S3 if this optional package exists. We never do.
    resolveAlias: { "@aws-sdk/client-s3": "./node_modules/server-only/empty.js" },
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;

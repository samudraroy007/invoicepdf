import type { NextConfig } from "next";

const nextConfig: NextConfig = {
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
    ];
  },
  // Every page reads per-request local data, so Cache Components (default on) stays off.
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;

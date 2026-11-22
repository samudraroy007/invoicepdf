import type { NextConfig } from "next";

const nextConfig: NextConfig = {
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

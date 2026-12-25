import type { MetadataRoute } from "next";

/** The public pages, for search engines. NEXT_PUBLIC_SITE_URL is read at build time. */
export default function sitemap(): MetadataRoute.Sitemap {
  const site = process.env.NEXT_PUBLIC_SITE_URL?.replace(/\/+$/, "");
  return site ? ["", "/pricing", "/contact", "/terms", "/privacy", "/refund", "/dpa", "/accessibility"].map((path) => ({ url: site + path })) : [];
}

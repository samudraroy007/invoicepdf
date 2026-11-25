// Works out which regional prices to *display*, from the request headers on the server. There is deliberately no
// way for the visitor to choose a country. This is still not proof of billing country: headers can be spoofed off
// Vercel/Cloudflare and Accept-Language is set by the browser. Checkout must verify the billing country server-side.
import { countryName, regionalPricing, type Currency, type RegionalPricing } from "./pricing.ts";

/** ip: set by the hosting edge from the connection's IP. language: estimated from Accept-Language. default: neither. */
export type CountrySource = "ip" | "language" | "default";

/** Edge headers carrying the IP-derived country, in priority order. Header names are case-insensitive. */
const IP_HEADERS = ["x-vercel-ip-country", "cf-ipcountry"];
const CODE = /^[A-Z]{2}$/i;

export function detectCountry(h: Headers): { country: string | null; source: CountrySource } {
  for (const name of IP_HEADERS) {
    const v = h.get(name)?.trim();
    if (v && /^T1$/i.test(v)) return { country: null, source: "default" }; // Tor: no usable location, and no language guess
    if (!v || !CODE.test(v) || /^XX$/i.test(v)) continue; // absent, malformed or "XX" (unknown): try the next source
    return { country: v.toUpperCase(), source: "ip" };
  }
  // Fallback only when no IP country is available (e.g. local development or another host).
  for (const part of (h.get("accept-language") ?? "").split(",")) {
    const region = part.split(";")[0].trim().split("-").find((s, i) => i > 0 && CODE.test(s));
    if (region) return { country: region.toUpperCase(), source: "language" };
  }
  return { country: null, source: "default" };
}

/** Subtle, non-editable note shown next to the plans. Only IP detection is worded as a definite country. */
export function regionLabel(country: string | null, source: CountrySource, currency: Currency) {
  const name = countryName(country);
  if (source === "ip" && name) return `Pricing shown for ${name} (${currency})`;
  if (source === "language" && name) return `Estimated pricing based on your browser region: ${name} (${currency})`;
  return `Standard international pricing (${currency})`;
}

export type DisplayPricing = { country: string | null; source: CountrySource; pricing: RegionalPricing; label: string };

/** Everything a page needs to show regional prices. Every pricing surface goes through this one function. */
export function resolveDisplayPricing(h: Headers): DisplayPricing {
  const { country, source } = detectCountry(h);
  const pricing = regionalPricing(country);
  return { country, source, pricing, label: regionLabel(pricing.country, source, pricing.currency) };
}

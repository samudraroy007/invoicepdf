// Works out which regional prices to show *and charge*, from the request on the server. There is deliberately no way
// for the visitor to choose a country. Only the platform we run on may name the IP country: on Netlify that is the
// function context's geo (not a header, so a client can't set it); on Vercel its own x-vercel-ip-country header.
// Accept-Language is a development-only guess: in production no trusted country means the default (Tier 1, USD).
import { getContext } from "@netlify/functions";
import { countryName, regionalPricing, type Currency, type RegionalPricing } from "./pricing.ts";

/** ip: set by the hosting platform from the connection's IP. language: estimated from Accept-Language (development only). default: neither. */
export type CountrySource = "ip" | "language" | "default";

const CODE = /^[A-Z]{2}$/i;

/** The IP country our host vouches for. Headers any client could send (cf-ipcountry, x-vercel-ip-country off Vercel) are ignored. */
export function hostCountry(h: Headers): string | undefined {
  if (process.env.VERCEL) return h.get("x-vercel-ip-country") ?? undefined; // Vercel overwrites this header itself
  try {
    return getContext().geo?.country?.code; // Netlify: request context from the platform, never from the request
  } catch {
    return undefined; // not inside a Netlify function (local dev, tests, other hosts)
  }
}

export function detectCountry(h: Headers, ip = hostCountry(h), dev = process.env.NODE_ENV !== "production"): { country: string | null; source: CountrySource } {
  const v = ip?.trim();
  if (v && /^T1$/i.test(v)) return { country: null, source: "default" }; // Tor: no usable location, and no language guess
  if (v && CODE.test(v) && !/^XX$/i.test(v)) return { country: v.toUpperCase(), source: "ip" }; // "XX" = unknown
  if (!dev) return { country: null, source: "default" }; // the browser must never pick the price in production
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

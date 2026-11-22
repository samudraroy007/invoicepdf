// Guesses the visitor's country to pick which prices to *display*. Never use this for billing: headers and
// Accept-Language are easy to spoof. The billing country must be verified server-side at checkout.

export type CountrySource = "chosen" | "location" | "language" | "default";

/** Hosting-provider headers carrying the IP-derived country (Vercel, Cloudflare). */
const IP_HEADERS = ["x-vercel-ip-country", "cf-ipcountry"];
const isCode = (v: string | null | undefined): v is string => !!v && /^[A-Z]{2}$/i.test(v) && !/^(XX|T1)$/i.test(v); // XX unknown, T1 Tor

/**
 * Order: the visitor's own choice (?country=), then IP country from the host, then the region in the browser's
 * preferred language (e.g. "en-IN"). "other" means the visitor chose a country we don't list.
 */
export function detectCountry(h: Headers, chosen?: string | null): { country: string | null; source: CountrySource } {
  if (chosen === "other") return { country: null, source: "chosen" };
  if (isCode(chosen)) return { country: chosen.toUpperCase(), source: "chosen" };
  for (const name of IP_HEADERS) {
    const v = h.get(name);
    if (isCode(v)) return { country: v.toUpperCase(), source: "location" };
  }
  for (const part of (h.get("accept-language") ?? "").split(",")) {
    const region = part.split(";")[0].trim().split("-").find((s, i) => i > 0 && /^[A-Z]{2}$/i.test(s));
    if (region) return { country: region.toUpperCase(), source: "language" };
  }
  return { country: null, source: "default" };
}

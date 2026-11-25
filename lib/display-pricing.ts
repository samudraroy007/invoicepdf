import { headers } from "next/headers";
import { resolveDisplayPricing } from "./region.ts";

/**
 * Regional display prices for the current request, resolved on the server from its headers. The landing page,
 * /pricing and /app/billing all call this, so they always agree; nothing is read from the URL, cookies or the client,
 * and nothing is persisted. Display only: never pass the result to checkout as an authority.
 */
export async function getDisplayPricing() {
  return resolveDisplayPricing(await headers());
}

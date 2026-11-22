// PLACEHOLDER DATA for screens whose backend does not exist yet (billing, accounts).
// Nothing here is real customer data. Every screen that uses it labels it as a placeholder.
// Plans and prices live in lib/pricing.ts.
import type { PlanId } from "./pricing.ts";

export const MOCK_PROFILE = { name: "", email: "", company: "" };

/** No account system or billing yet, so nobody has a plan. */
export const MOCK_SUBSCRIPTION: { planId: PlanId | null; status: "not_connected" } = { planId: null, status: "not_connected" };

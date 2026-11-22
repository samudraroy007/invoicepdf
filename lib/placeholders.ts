// PLACEHOLDER DATA for screens whose backend does not exist yet (billing, accounts).
// Nothing here is real customer data. Every screen that uses it labels it as a placeholder.

export type Plan = { name: string; price: string; period: string; blurb: string; features: string[]; cta: string; featured?: boolean };

// Prices are placeholders until final pricing is decided.
export const PLANS: Plan[] = [
  {
    name: "Starter",
    price: "₹—",
    period: "/month",
    blurb: "For independent bookkeepers getting started.",
    features: ["Up to 50 invoices per month", "Invoice and line-item extraction", "Excel and CSV exports", "Validation flags"],
    cta: "Start with Starter",
  },
  {
    name: "Professional",
    price: "₹—",
    period: "/month",
    blurb: "For accountants handling several clients.",
    features: ["Up to 250 invoices per month", "Everything in Starter", "Batch uploads", "Processing history"],
    cta: "Start with Professional",
    featured: true,
  },
  {
    name: "Firm",
    price: "₹—",
    period: "/month",
    blurb: "For firms and AP teams with higher volume.",
    features: ["Up to 500 invoices per month", "Everything in Professional", "Priority processing", "Email support"],
    cta: "Start with Firm",
  },
];

export const MOCK_PROFILE = { name: "", email: "", company: "" };

export const MOCK_SUBSCRIPTION = { plan: "No plan", status: "Billing not connected", usage: null as number | null, limit: null as number | null };

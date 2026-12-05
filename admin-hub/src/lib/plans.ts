// Same as MANUAL_PLAN_ID and PLANS[...].monthlyPages in the main app's lib/billing.ts and lib/pricing.ts; keep them in step.
/** provider_plan_id of a plan given by hand here: no Razorpay subscription behind it, ends at current_period_end. */
export const MANUAL_PLAN_ID = "admin";
export const PLAN_PAGES = { starter: 200, pro: 1_000, business: 4_000 } as const;

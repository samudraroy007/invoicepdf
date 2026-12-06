// Same as MANUAL_PLAN_ID and PLANS[...].monthlyPages in the main app's lib/billing.ts and lib/pricing.ts; keep them in step.
/** provider_plan_id of a plan given by hand here: no Razorpay subscription behind it, ends at current_period_end. */
export const MANUAL_PLAN_ID = "admin";
export const PLAN_PAGES = { starter: 150, pro: 350, business: 1_200, api: 2_000 } as const;

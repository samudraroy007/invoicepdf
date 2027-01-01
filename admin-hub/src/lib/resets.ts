import { db, must } from "@/lib/supabase";

/** First day of this UTC month, YYYY-MM-DD: the main app's usage and top-up period. */
export const thisMonth = () => `${new Date().toISOString().slice(0, 7)}-01`;

/** Prefix of a reset's provider_order_id in page_topups; Razorpay's own ids start with "order_". */
export const RESET_ID = "admin_reset_";

/** Pages admins already gave back to a customer this month by resetting their page limit. */
export async function pagesReset(userId: string) {
  const rows = must(await db().from("page_topups").select("pages").eq("user_id", userId).eq("period_start", thisMonth()).like("provider_order_id", `${RESET_ID}%`)) as { pages: number }[];
  return rows.reduce((n, r) => n + r.pages, 0);
}

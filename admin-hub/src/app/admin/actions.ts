"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { audit, requireAdmin } from "@/lib/auth";
import { MANUAL_PLAN_ID, PLAN_PAGES } from "@/lib/plans";
import { razorpay } from "@/lib/razorpay";
import { pagesReset, RESET_ID, thisMonth } from "@/lib/resets";
import { db, must } from "@/lib/supabase";

const LIVE_STATUSES = ["authenticated", "active", "pending"]; // as in the main app's lib/billing.ts

/** Back to the form's page with a message banner. Only our own /admin pages. */
function back(formData: FormData, key: "ok" | "error", msg: string): never {
  const path = String(formData.get("back") ?? "").split("?")[0];
  const safe = /^\/admin\/[\w\-/]*$/.test(path) && !path.includes("//") ? path : "/admin/dashboard";
  redirect(`${safe}?${key}=${encodeURIComponent(msg)}`);
}

const razorpayPost = (path: string, body: unknown) => razorpay(path, body);

/** Cancels a customer's plan: at the end of the paid period if active, at once if nothing is paid yet. */
export async function cancelPlan(formData: FormData) {
  const admin = await requireAdmin();
  let msg: string;
  try {
    const sub = must(await db().from("subscriptions").select("*").eq("id", String(formData.get("id") ?? "")).maybeSingle());
    if (!sub) throw new Error("Subscription not found.");
    if (sub.cancel_at_period_end) throw new Error("Already set to cancel.");
    if (!LIVE_STATUSES.includes(sub.status)) throw new Error(`Status is ${sub.status}: nothing to cancel.`);
    const atPeriodEnd = sub.status === "active";
    // Same two steps as cancelSubscription in the main app's lib/billing.ts; keep them in step.
    if (sub.provider_plan_id !== MANUAL_PLAN_ID)
      await razorpayPost(`/subscriptions/${encodeURIComponent(sub.provider_subscription_id)}/cancel`, { cancel_at_cycle_end: atPeriodEnd });
    must(await db().from("subscriptions").update({ cancel_at_period_end: true }).eq("id", sub.id));
    await audit(admin, "subscription.cancel", sub.user_id, { subscription: sub.provider_subscription_id, plan: sub.plan, at_period_end: atPeriodEnd });
    msg = atPeriodEnd || sub.current_period_end ? "Cancelled. They keep the plan until the paid period ends." : "Cancelled now (nothing was paid for this period).";
  } catch (e) {
    back(formData, "error", (e as Error).message);
  }
  revalidatePath("/admin", "layout");
  back(formData, "ok", msg);
}

/**
 * Gives a customer a plan for free until a date (end of that day, UTC), or changes the plan or end date of one given
 * before. No Razorpay subscription is made; the main app ends it on that date. Refused while they pay through Razorpay.
 */
export async function grantPlan(formData: FormData) {
  const admin = await requireAdmin();
  const userId = String(formData.get("user_id") ?? "");
  const plan = String(formData.get("plan") ?? "") as keyof typeof PLAN_PAGES;
  const until = String(formData.get("until") ?? "");
  let msg: string;
  try {
    if (!/^[0-9a-f-]{36}$/i.test(userId)) throw new Error("Unknown customer.");
    if (!(plan in PLAN_PAGES)) throw new Error("Choose a plan.");
    const end = new Date(`${until}T23:59:59Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(until) || isNaN(end.getTime())) throw new Error("Choose an end date.");
    if (end.getTime() <= Date.now()) throw new Error("The end date must be today or later.");
    const live = must(await db().from("subscriptions").select("*").eq("user_id", userId).in("status", LIVE_STATUSES).maybeSingle());
    if (live && live.provider_plan_id !== MANUAL_PLAN_ID)
      throw new Error("They pay through Razorpay. End that plan now first, then give one here.");
    const fields = { plan, monthly_page_limit: PLAN_PAGES[plan], current_period_end: end.toISOString(), cancel_at_period_end: false };
    if (live) must(await db().from("subscriptions").update(fields).eq("id", live.id));
    else
      must(await db().from("subscriptions").insert({
        ...fields, user_id: userId, status: "active", provider_subscription_id: `admin_${crypto.randomUUID()}`,
        provider_plan_id: MANUAL_PLAN_ID, current_period_start: new Date().toISOString(),
      }));
    await audit(admin, live ? "subscription.manual_update" : "subscription.manual_grant", userId, { plan, until: end.toISOString(), was: live ? { plan: live.plan, until: live.current_period_end } : null });
    msg = `${live ? "Updated" : "Gave"}: ${plan} until ${until} (UTC).`;
  } catch (e) {
    back(formData, "error", (e as Error).message);
  }
  revalidatePath("/admin", "layout");
  back(formData, "ok", msg);
}

/** Ends a customer's plan right away. A given plan just closes; a Razorpay plan is cancelled now and the webhook records it. */
export async function endPlanNow(formData: FormData) {
  const admin = await requireAdmin();
  try {
    const sub = must(await db().from("subscriptions").select("*").eq("id", String(formData.get("id") ?? "")).maybeSingle());
    if (!sub) throw new Error("Subscription not found.");
    if (!LIVE_STATUSES.includes(sub.status)) throw new Error(`Status is ${sub.status}: nothing to end.`);
    if (sub.provider_plan_id === MANUAL_PLAN_ID) {
      must(await db().from("subscriptions").update({ status: "cancelled", current_period_end: new Date().toISOString() }).eq("id", sub.id));
    } else {
      await razorpayPost(`/subscriptions/${encodeURIComponent(sub.provider_subscription_id)}/cancel`, { cancel_at_cycle_end: false });
      // An upgrade stays authenticated until its first renewal, and the main app keeps it until the paid period ends, so end that too.
      must(await db().from("subscriptions").update({ cancel_at_period_end: true, ...(sub.status === "authenticated" && { current_period_end: new Date().toISOString() }) }).eq("id", sub.id));
    }
    await audit(admin, "subscription.end_now", sub.user_id, { subscription: sub.provider_subscription_id, plan: sub.plan });
  } catch (e) {
    back(formData, "error", (e as Error).message);
  }
  revalidatePath("/admin", "layout");
  back(formData, "ok", "Ended. They're on the free allowance now (a Razorpay plan shows as cancelled once Razorpay confirms).");
}

/**
 * Gives a customer their full page limit again this month. Usage records stay (they're the history the reports use);
 * the pages used so far are given back as a free top-up, which the main app adds to this month's limit.
 */
export async function resetPageLimit(formData: FormData) {
  const admin = await requireAdmin();
  const userId = String(formData.get("user_id") ?? "");
  let pages = 0;
  try {
    if (!/^[0-9a-f-]{36}$/i.test(userId)) throw new Error("Unknown customer.");
    const [customer] = must(await db().rpc("admin_list_customers", { p_user: userId, p_limit: 1 })) as { pages_this_month: number }[];
    if (!customer) throw new Error("Customer not found.");
    const used = Number(customer.pages_this_month);
    pages = used - (await pagesReset(userId));
    if (pages <= 0) throw new Error("Nothing to reset: no pages used since the start of the month or the last reset.");
    // The id is the same for the same usage, so a double click gives the pages back once.
    must(await db().from("page_topups").upsert(
      { user_id: userId, provider_order_id: `${RESET_ID}${userId}_${thisMonth()}_${used}`, pages, amount: 0, currency: "USD", period_start: thisMonth() },
      { onConflict: "provider_order_id", ignoreDuplicates: true }));
    await audit(admin, "usage.reset", userId, { pages });
  } catch (e) {
    back(formData, "error", (e as Error).message);
  }
  revalidatePath("/admin", "layout");
  back(formData, "ok", `Page limit reset: ${pages} used page${pages === 1 ? "" : "s"} given back for this month.`);
}

const BUCKET = "documents"; // the main app's UPLOAD_BUCKET; every object of a user is under `<user_id>/`

/**
 * Permanently deletes a customer, like their own Delete account button: ends any Razorpay plan at once (so it can't
 * charge a deleted account), removes their files, then deletes the auth user, which cascades every owned row.
 * Optionally blocks the email so it can never sign up again (a trigger on auth.users refuses it).
 */
export async function deleteCustomer(formData: FormData) {
  const admin = await requireAdmin();
  const userId = String(formData.get("user_id") ?? "");
  const block = formData.get("block") === "on";
  let email = "";
  try {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId)) throw new Error("Unknown customer.");
    const { data, error } = await db().auth.admin.getUserById(userId);
    if (error || !data.user) throw new Error("Customer not found.");
    email = data.user.email?.toLowerCase() ?? "";
    if (must(await db().from("admin_users").select("id").eq("user_id", userId).maybeSingle())) throw new Error("This account is an admin. Remove it on the Admins page first.");
    if (String(formData.get("confirm") ?? "").trim().toLowerCase() !== email) throw new Error("Type the customer's email exactly to confirm.");

    const live = must(await db().from("subscriptions").select("*").eq("user_id", userId).in("status", LIVE_STATUSES).maybeSingle());
    if (live && live.provider_plan_id !== MANUAL_PLAN_ID)
      await razorpayPost(`/subscriptions/${encodeURIComponent(live.provider_subscription_id)}/cancel`, { cancel_at_cycle_end: false });
    // Payment windows left open: closed too, or they could be paid for an account that is gone. One that already expired can't be.
    const open = must(await db().from("subscriptions").select("provider_subscription_id").eq("user_id", userId).eq("status", "created")) ?? [];
    await Promise.allSettled(open.map((s) => razorpayPost(`/subscriptions/${encodeURIComponent(s.provider_subscription_id)}/cancel`, { cancel_at_cycle_end: false })));

    const bucket = db().storage.from(BUCKET);
    for (let round = 0; ; round++) {
      if (round === 1000) throw new Error("Their files didn't all delete. Try again.");
      const { data: objs, error: e1 } = await bucket.list(userId, { limit: 1000 });
      if (e1) throw new Error("Couldn't list their files. Try again.");
      if (!objs?.length) break;
      const { error: e2 } = await bucket.remove(objs.map((o) => `${userId}/${o.name}`));
      if (e2) throw new Error("Couldn't delete their files. Try again.");
    }

    if (block && email) must(await db().from("blocked_emails").upsert({ email, reason: "deleted by admin", blocked_by: admin.id }, { onConflict: "email", ignoreDuplicates: true }));
    const del = await db().auth.admin.deleteUser(userId);
    if (del.error) throw new Error(`Couldn't delete the account: ${del.error.message}`);
    await audit(admin, "customer.delete", userId, { blocked: block, razorpay_cancelled: !!live && live.provider_plan_id !== MANUAL_PLAN_ID });
  } catch (e) {
    back(formData, "error", (e as Error).message);
  }
  revalidatePath("/admin", "layout");
  redirect(`/admin/customers?ok=${encodeURIComponent(`${email} and all their data are deleted${block ? ", and the email is blocked" : ""}.`)}`);
}

/** Lets a blocked email sign up again. */
export async function unblockEmail(formData: FormData) {
  const admin = await requireAdmin();
  const email = String(formData.get("email") ?? "").trim().toLowerCase();
  try {
    must(await db().from("blocked_emails").delete().eq("email", email));
    await audit(admin, "email.unblock", null, { email });
  } catch (e) {
    back(formData, "error", (e as Error).message);
  }
  revalidatePath("/admin/customers");
  back(formData, "ok", `${email} can sign up again.`);
}

/** Superadmin: make an existing account an admin, or change an admin's role. */
export async function addAdmin(formData: FormData) {
  const admin = await requireAdmin("superadmin");
  const email = String(formData.get("email") ?? "").trim().toLowerCase();
  const role = formData.get("role") === "superadmin" ? "superadmin" : "admin";
  try {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("Enter an email address.");
    const profile = must(await db().from("profiles").select("user_id").eq("email", email).maybeSingle());
    if (!profile) throw new Error("No account with that email. They must sign in once with Google (on the main app or here) first.");
    if (profile.user_id === admin.user_id) throw new Error("You can't change your own access.");
    must(await db().from("admin_users").upsert({ user_id: profile.user_id, email, role, is_active: true }, { onConflict: "user_id" }));
    await audit(admin, "admin.add", profile.user_id, { email, role });
  } catch (e) {
    back(formData, "error", (e as Error).message);
  }
  revalidatePath("/admin/admins");
  back(formData, "ok", `${email} is now ${role === "superadmin" ? "a superadmin" : "an admin"}. They set up 2-step codes on first sign-in.`);
}

/** Superadmin: turn an admin's access off or back on. */
export async function setAdminActive(formData: FormData) {
  const admin = await requireAdmin("superadmin");
  const active = formData.get("active") === "true";
  let email = "";
  try {
    const id = String(formData.get("id") ?? "");
    if (id === admin.id) throw new Error("You can't change your own access.");
    const row = must(await db().from("admin_users").update({ is_active: active }).eq("id", id).select("user_id, email").maybeSingle());
    if (!row) throw new Error("Admin not found.");
    email = row.email;
    await audit(admin, active ? "admin.activate" : "admin.deactivate", row.user_id, { email });
  } catch (e) {
    back(formData, "error", (e as Error).message);
  }
  revalidatePath("/admin/admins");
  back(formData, "ok", `${email} ${active ? "can sign in again" : "can no longer sign in"}.`);
}

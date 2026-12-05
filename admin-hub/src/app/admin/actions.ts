"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { audit, requireAdmin } from "@/lib/auth";
import { db, must } from "@/lib/supabase";

const LIVE_STATUSES = ["authenticated", "active", "pending"]; // as in the main app's lib/billing.ts

/** Back to the form's page with a message banner. Only our own /admin pages. */
function back(formData: FormData, key: "ok" | "error", msg: string): never {
  const path = String(formData.get("back") ?? "").split("?")[0];
  const safe = /^\/admin\/[\w\-/]*$/.test(path) && !path.includes("//") ? path : "/admin/dashboard";
  redirect(`${safe}?${key}=${encodeURIComponent(msg)}`);
}

async function razorpayPost(path: string, body: unknown) {
  const id = process.env.RAZORPAY_KEY_ID?.trim(), secret = process.env.RAZORPAY_KEY_SECRET?.trim();
  if (!id || !secret) throw new Error("RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET are not set on this admin site.");
  const res = await fetch("https://api.razorpay.com/v1" + path, {
    method: "POST",
    headers: { authorization: "Basic " + Buffer.from(`${id}:${secret}`).toString("base64"), "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Razorpay ${res.status}: ${json?.error?.description || "request failed"}`);
}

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
    await razorpayPost(`/subscriptions/${encodeURIComponent(sub.provider_subscription_id)}/cancel`, { cancel_at_cycle_end: atPeriodEnd });
    must(await db().from("subscriptions").update({ cancel_at_period_end: true }).eq("id", sub.id));
    await audit(admin, "subscription.cancel", sub.user_id, { subscription: sub.provider_subscription_id, plan: sub.plan, at_period_end: atPeriodEnd });
    msg = atPeriodEnd ? "Cancelled. They keep the plan until the paid period ends." : "Cancelled now (nothing was paid for this period).";
  } catch (e) {
    back(formData, "error", (e as Error).message);
  }
  revalidatePath("/admin", "layout");
  back(formData, "ok", msg);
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

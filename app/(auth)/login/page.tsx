import type { Metadata } from "next";
import Link from "next/link";
import { AuthCard } from "@/components/auth/AuthCard";
import { AuthForm } from "@/components/auth/AuthForm";
import { GoogleButton } from "@/components/auth/GoogleButton";
import { logIn } from "../actions";
import { safeNext } from "@/lib/auth";
import { authConfigured } from "@/lib/supabase/config";
import { BRAND } from "@/lib/brand";

export const metadata: Metadata = { title: "Log in" };

const NOTICE: Record<string, string> = {
  link: "That link is invalid or has expired. Log in, or request a new verification or reset email.",
  oauth: "Google sign-in didn't complete. It may have been cancelled or timed out. Try again, or log in with email.",
  signed_out: "You're logged out.",
  account_deleted: "Your account and all of its data have been permanently deleted.",
};

export default async function LoginPage({ searchParams }: PageProps<"/login">) {
  const q = await searchParams;
  const notice = typeof q.error === "string" ? NOTICE[q.error] : q.account_deleted ? NOTICE.account_deleted : q.signed_out ? NOTICE.signed_out : null;
  return (
    <AuthCard
      title="Log in"
      description={`Welcome back to ${BRAND.name}.`}
      footer={<>New here? <Link href="/signup" className="font-medium text-violet hover:underline">Create an account</Link></>}
    >
      {notice && <p role="status" className={`mb-4 rounded-lg px-3 py-2 text-sm ${q.error ? "bg-red-soft text-red" : "bg-side text-muted"}`}>{notice}</p>}
      {authConfigured() && <GoogleButton next={safeNext(q.next)} />}
      <AuthForm
        submitLabel="Log in"
        action={logIn}
        hidden={{ next: safeNext(q.next) }}
        fields={[
          { name: "email", label: "Email", type: "email", autoComplete: "email" },
          { name: "password", label: "Password", type: "password", autoComplete: "current-password", aside: <Link href="/forgot-password" className="text-xs text-violet hover:underline">Forgot password?</Link> },
        ]}
      />
      {!authConfigured() && process.env.NODE_ENV !== "production" && <Link href="/app" className="btn mt-3 w-full justify-center py-2">Open the local workspace</Link>}
    </AuthCard>
  );
}

import type { Metadata } from "next";
import Link from "next/link";
import { AuthCard } from "@/components/auth/AuthCard";
import { AuthForm } from "@/components/auth/AuthForm";
import { BRAND } from "@/lib/brand";

export const metadata: Metadata = { title: "Log in" };

export default function LoginPage() {
  return (
    <AuthCard
      title="Log in"
      description={`Welcome back to ${BRAND.name}.`}
      footer={<>New here? <Link href="/signup" className="font-medium text-violet hover:underline">Create an account</Link></>}
    >
      <AuthForm
        submitLabel="Log in"
        notice="Sign-in isn't connected yet. You can use the app without an account for now."
        fields={[
          { name: "email", label: "Email", type: "email", autoComplete: "email" },
          { name: "password", label: "Password", type: "password", autoComplete: "current-password", aside: <Link href="/forgot-password" className="text-xs text-violet hover:underline">Forgot password?</Link> },
        ]}
      />
      <Link href="/app" className="btn mt-3 w-full justify-center py-2">Open the app</Link>
    </AuthCard>
  );
}

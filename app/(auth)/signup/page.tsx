import type { Metadata } from "next";
import Link from "next/link";
import { AuthCard } from "@/components/auth/AuthCard";
import { AuthForm } from "@/components/auth/AuthForm";
import { signUp } from "../actions";

export const metadata: Metadata = { title: "Create account" };

export default function SignupPage() {
  return (
    <AuthCard
      title="Create your account"
      description="Start converting supplier invoices to Excel."
      footer={<>Already have an account? <Link href="/login" className="font-medium text-violet hover:underline">Log in</Link></>}
    >
      <AuthForm
        submitLabel="Create account"
        action={signUp}
        fields={[
          { name: "name", label: "Full name", type: "text", autoComplete: "name" },
          { name: "email", label: "Work email", type: "email", autoComplete: "email" },
          { name: "password", label: "Password", type: "password", autoComplete: "new-password", minLength: 8, hint: "At least 8 characters." },
        ]}
      />
      <p className="mt-4 text-center text-xs text-muted">
        By creating an account you agree to the <Link href="/terms" className="underline">Terms</Link> and <Link href="/privacy" className="underline">Privacy policy</Link>.
      </p>
    </AuthCard>
  );
}

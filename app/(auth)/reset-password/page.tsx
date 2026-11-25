import type { Metadata } from "next";
import Link from "next/link";
import { AuthCard } from "@/components/auth/AuthCard";
import { AuthForm } from "@/components/auth/AuthForm";
import { authConfigured } from "@/lib/supabase/config";
import { currentUser } from "@/lib/supabase/server";
import { setNewPassword } from "../actions";

export const metadata: Metadata = { title: "Choose a new password" };

/** Reached from the password-reset email, which signs the user in for this step only. */
export default async function ResetPasswordPage() {
  const user = authConfigured() ? await currentUser() : null;
  if (!user)
    return (
      <AuthCard title="Reset link expired" description="This password reset link has expired or was already used." footer={<Link href="/login" className="font-medium text-violet hover:underline">Back to log in</Link>}>
        <Link href="/forgot-password" className="btn-primary w-full justify-center py-2">Request a new link</Link>
      </AuthCard>
    );
  return (
    <AuthCard title="Choose a new password" description={<>For {user.email}. You&apos;ll stay logged in afterwards.</>}>
      <AuthForm
        submitLabel="Save new password"
        action={setNewPassword}
        fields={[
          { name: "password", label: "New password", type: "password", autoComplete: "new-password", minLength: 8, hint: "At least 8 characters." },
          { name: "confirm", label: "Repeat new password", type: "password", autoComplete: "new-password", minLength: 8 },
        ]}
      />
    </AuthCard>
  );
}

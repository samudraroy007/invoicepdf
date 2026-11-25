import type { Metadata } from "next";
import Link from "next/link";
import { MailCheck } from "lucide-react";
import { AuthCard } from "@/components/auth/AuthCard";
import { AuthForm } from "@/components/auth/AuthForm";
import { resendVerification } from "../actions";

export const metadata: Metadata = { title: "Verify your email" };

export default async function VerifyEmailPage({ searchParams }: PageProps<"/verify-email">) {
  const sent = (await searchParams).sent === "1";
  return (
    <AuthCard title="Check your email" footer={<Link href="/login" className="font-medium text-violet hover:underline">Back to log in</Link>}>
      <div className="-mt-2 space-y-4 text-sm text-muted">
        <span className="grid size-11 place-items-center rounded-xl bg-violet-soft text-violet"><MailCheck className="size-5" aria-hidden /></span>
        <p>{sent ? "Your account was created and we sent" : "We send"} a verification link to the address you signed up with. Open it to activate your account.</p>
        <p>Didn&apos;t get it? Check your spam folder, or enter your email to request a new link.</p>
        <AuthForm submitLabel="Resend verification email" action={resendVerification} fields={[{ name: "email", label: "Email", type: "email", autoComplete: "email" }]} />
      </div>
    </AuthCard>
  );
}

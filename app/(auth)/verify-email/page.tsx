import type { Metadata } from "next";
import Link from "next/link";
import { MailCheck } from "lucide-react";
import { AuthCard } from "@/components/auth/AuthCard";

export const metadata: Metadata = { title: "Verify your email" };

export default function VerifyEmailPage() {
  return (
    <AuthCard title="Check your email" footer={<Link href="/login" className="font-medium text-violet hover:underline">Back to log in</Link>}>
      <div className="-mt-2 space-y-4 text-sm text-muted">
        <span className="grid size-11 place-items-center rounded-xl bg-violet-soft text-violet"><MailCheck className="size-5" aria-hidden /></span>
        <p>We send a verification link to the address you signed up with. Open it to activate your account, then log in.</p>
        <p>Didn&apos;t get it? Check your spam folder, or request a new link.</p>
        <button className="btn w-full justify-center py-2" disabled title="Not connected yet">Resend verification email</button>
        <p className="rounded-lg bg-side px-3 py-2 text-xs">Email verification isn&apos;t connected yet, so no email has been sent.</p>
      </div>
    </AuthCard>
  );
}

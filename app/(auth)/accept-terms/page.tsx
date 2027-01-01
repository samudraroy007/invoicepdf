import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { acceptTerms, logOut } from "@/app/(auth)/actions";
import { AuthCard } from "@/components/auth/AuthCard";
import { SubmitButton } from "@/components/bits";
import { LeaveForm } from "@/components/leave";
import { DeleteAccountForm } from "@/components/DeleteAccountForm";
import { BRAND } from "@/lib/brand";
import { authConfigured } from "@/lib/supabase/config";
import { currentUser } from "@/lib/supabase/server";
import { hasAcceptedTerms } from "@/lib/terms";

export const metadata: Metadata = { title: "Accept the terms", robots: { index: false } };

export default async function AcceptTermsPage({ searchParams }: PageProps<"/accept-terms">) {
  if (!authConfigured()) redirect("/app");
  const user = await currentUser();
  if (!user) redirect("/login");
  if (await hasAcceptedTerms(user.id)) redirect("/app");
  const { error } = await searchParams;
  return (
    <AuthCard title="Before you start" description={`Signed in as ${user.email ?? "your account"}.`}>
      {error && <p role="alert" className="mb-4 rounded-lg bg-red-soft px-3 py-2 text-sm text-red">{error === "save" ? "That couldn't be saved. Try again shortly." : "Tick the box to continue."}</p>}
      <LeaveForm action={acceptTerms} className="space-y-4">
        <label className="flex items-start gap-3 text-sm">
          <input type="checkbox" name="agree" required className="mt-0.5 size-4 shrink-0 accent-accent" />
          <span>I am 18 or older, and I agree to the <Link href="/terms" target="_blank" className="text-accent underline">Terms of service</Link> and have read the <Link href="/privacy" target="_blank" className="text-accent underline">Privacy policy</Link>.</span>
        </label>
        <p className="text-xs text-muted">Invoices you upload are read by an AI service, which can make mistakes. {BRAND.name} never uses them to train AI.</p>
        <SubmitButton label="Continue" busy="Opening your dashboard…" className="btn-primary w-full justify-center py-2" />
      </LeaveForm>
      <LeaveForm action={logOut} className="mt-3"><SubmitButton label="Log out" busy="Logging out…" className="btn w-full justify-center py-2" /></LeaveForm>
      <details className="mt-6 text-sm text-muted">
        <summary className="cursor-pointer">Don&apos;t agree? Delete your account</summary>
        <div className="mt-3"><DeleteAccountForm email={user.email ?? ""} /></div>
      </details>
    </AuthCard>
  );
}

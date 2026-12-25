import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { acceptTerms, logOut } from "@/app/(auth)/actions";
import { AuthCard } from "@/components/auth/AuthCard";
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
      <form action={acceptTerms} className="space-y-4">
        <label className="flex items-start gap-3 text-sm">
          <input type="checkbox" name="agree" required className="mt-0.5 size-4 shrink-0 accent-violet" />
          <span>I am 18 or older, and I agree to the <Link href="/terms" target="_blank" className="text-violet underline">Terms of service</Link> and have read the <Link href="/privacy" target="_blank" className="text-violet underline">Privacy policy</Link>.</span>
        </label>
        <p className="text-xs text-muted">Invoices you upload are read by an AI service, which can make mistakes. {BRAND.name} never uses them to train AI.</p>
        <button className="btn-primary w-full justify-center py-2">Continue</button>
      </form>
      <form action={logOut} className="mt-3"><button className="btn w-full justify-center py-2">Log out</button></form>
      <details className="mt-6 text-sm text-muted">
        <summary className="cursor-pointer">Don&apos;t agree? Delete your account</summary>
        <div className="mt-3"><DeleteAccountForm email={user.email ?? ""} /></div>
      </details>
    </AuthCard>
  );
}

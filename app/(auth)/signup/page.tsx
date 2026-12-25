import type { Metadata } from "next";
import Link from "next/link";
import { AuthCard } from "@/components/auth/AuthCard";
import { GoogleButton } from "@/components/auth/GoogleButton";
import { authConfigured } from "@/lib/supabase/config";

export const metadata: Metadata = { title: "Create account", description: "Create an account and turn supplier invoice PDFs into reviewed Excel or CSV files." };

export default function SignupPage() {
  return (
    <AuthCard
      title="Create your account"
      description="Start converting supplier invoices to Excel."
      footer={<>Already have an account? <Link href="/login" className="font-medium text-violet hover:underline">Log in</Link></>}
    >
      {authConfigured() ? <GoogleButton next="/app" /> : process.env.NODE_ENV !== "production" && <Link href="/app" className="btn w-full justify-center py-2">Open the local workspace</Link>}
      <p className="mt-4 text-center text-xs text-muted">
        For people aged 18 and over. After Google signs you in, we ask you to accept the <Link href="/terms" className="underline">Terms</Link> and <Link href="/privacy" className="underline">Privacy policy</Link>.
      </p>
    </AuthCard>
  );
}

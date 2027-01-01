import Link from "next/link";
import { Logo } from "@/components/ui";
import { ThemeToggle } from "@/components/ThemeToggle";
import { authConfigured } from "@/lib/supabase/config";

export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-screen flex-col">
      <header className="mx-auto flex w-full max-w-6xl items-center px-4 py-5 sm:px-6">
        <Logo />
        <Link href="/" className="mr-3 ml-auto text-sm text-muted hover:text-ink">Back to site</Link>
        <ThemeToggle />
      </header>
      <main className="flex flex-1 items-start justify-center px-4 pt-6 pb-16 sm:pt-12">
        <div className="w-full max-w-sm">
          {children}
          {!authConfigured() && <p className="mt-6 text-center text-xs text-muted">Accounts aren&apos;t set up on this server (Supabase settings missing), so these forms can&apos;t sign anyone in.</p>}
        </div>
      </main>
    </div>
  );
}

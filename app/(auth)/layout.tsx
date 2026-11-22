import Link from "next/link";
import { Logo } from "@/components/ui";

export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-screen flex-col bg-side">
      <header className="mx-auto flex w-full max-w-6xl items-center px-4 py-5 sm:px-6">
        <Logo />
        <Link href="/" className="ml-auto text-sm text-muted hover:text-ink">Back to site</Link>
      </header>
      <main className="flex flex-1 items-start justify-center px-4 pt-6 pb-16 sm:pt-12">
        <div className="w-full max-w-sm">
          {children}
          <p className="mt-6 text-center text-xs text-muted">Preview: accounts are not live yet. Nothing you enter here is sent or stored.</p>
        </div>
      </main>
    </div>
  );
}

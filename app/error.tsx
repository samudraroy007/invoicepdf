"use client";
import Link from "next/link";

/** Public and sign-in pages (the workspace has its own). Deliberately generic: no error text, paths or stack traces. */
export default function PageError({ retry }: { error: unknown; retry: () => void }) {
  return (
    <main className="mx-auto max-w-md px-4 py-24 text-center">
      <h1 className="text-2xl font-semibold tracking-tight">This page couldn&apos;t be loaded</h1>
      <p className="mt-2 text-sm text-muted">Something went wrong on our side. Try again in a moment.</p>
      <div className="mt-6 flex justify-center gap-2">
        <button type="button" className="btn-primary" onClick={() => retry()}>Try again</button>
        <Link href="/" className="btn">Go to the home page</Link>
      </div>
    </main>
  );
}

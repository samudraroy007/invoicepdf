"use client";

// Shown when any admin page crashes. Shows no error details (they can contain internals); the console has them.
export default function ErrorPage({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <main className="flex min-h-full flex-1 flex-col items-center justify-center gap-4 p-8 text-center">
      <h1 className="text-xl font-bold">Something went wrong</h1>
      <p>This page hit an error. Try again, or reload the page.</p>
      <button type="button" onClick={reset} className="rounded-lg bg-violet px-4 py-2 font-bold text-white">
        Try again
      </button>
    </main>
  );
}

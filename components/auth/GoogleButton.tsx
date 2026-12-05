"use client";
import { useState } from "react";
import { AlertCircle, LoaderCircle } from "lucide-react";
import { supabaseBrowser } from "@/lib/supabase/client";

/** Starts Google OAuth in the browser; Supabase sends the user back to /auth/callback, which creates the session. */
export function GoogleButton({ next }: { next: string }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function start() {
    setPending(true);
    setError(null);
    // Default destination: plain callback URL, so it matches the Supabase redirect allow-list exactly.
    const redirectTo = `${window.location.origin}/auth/callback${next === "/app" ? "" : `?next=${encodeURIComponent(next)}`}`;
    try {
      const { error } = await supabaseBrowser().auth.signInWithOAuth({ provider: "google", options: { redirectTo, queryParams: { prompt: "select_account" } } });
      if (!error) return; // the browser is now leaving for Google
      console.error("Google sign-in failed to start", error);
    } catch (e) {
      console.error("Google sign-in failed to start", e);
    }
    setError("Couldn't start Google sign-in. Check your connection and try again, or log in with email below.");
    setPending(false);
  }

  return (
    <div className="mb-5">
      <button type="button" onClick={start} disabled={pending} className="btn w-full justify-center gap-2 py-2">
        {pending ? <LoaderCircle className="size-4 animate-spin" aria-hidden /> : <GoogleMark />} Continue with Google
      </button>
      {error && (
        <p role="alert" className="mt-3 flex items-start gap-2 rounded-lg bg-red-soft px-3 py-2 text-sm text-red">
          <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden />{error}
        </p>
      )}
      <div className="mt-5 flex items-center gap-3 text-xs text-muted" aria-hidden>
        <span className="h-px flex-1 bg-line" /> or <span className="h-px flex-1 bg-line" />
      </div>
    </div>
  );
}

const GoogleMark = () => (
  <svg viewBox="0 0 48 48" className="size-4" aria-hidden>
    <path fill="#EA4335" d="M24 9.5c3.5 0 6.6 1.2 9.1 3.6l6.8-6.8C35.8 2.4 30.3 0 24 0 14.6 0 6.6 5.4 2.6 13.2l7.9 6.2C12.4 13.7 17.7 9.5 24 9.5z" />
    <path fill="#4285F4" d="M46.1 24.5c0-1.6-.1-3.1-.4-4.5H24v9h12.4c-.5 2.9-2.2 5.3-4.6 7l7.2 5.6c4.2-3.9 7.1-9.6 7.1-17.1z" />
    <path fill="#FBBC05" d="M10.5 28.6c-.5-1.4-.8-2.9-.8-4.6s.3-3.2.8-4.6l-7.9-6.2C.9 16.6 0 20.2 0 24s.9 7.4 2.6 10.8l7.9-6.2z" />
    <path fill="#34A853" d="M24 48c6.5 0 11.9-2.1 15.9-5.8l-7.2-5.6c-2 1.4-4.7 2.3-8.7 2.3-6.3 0-11.6-4.2-13.5-10l-7.9 6.2C6.6 42.6 14.6 48 24 48z" />
  </svg>
);

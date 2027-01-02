"use client";

import { Suspense, useEffect } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { clearAdminActivityClock, resetAdminActivityClock } from "@/hooks/useInactivityLogout";
import { GoogleMark } from "@/components/GoogleMark";
import { isSafeNextPath } from "@/lib/paths";

function LoginContent() {
  const router = useRouter();
  const params = useSearchParams();
  const reason = params.get("reason");
  const error =
    params.get("error") ??
    (reason === "inactive" ? "You were signed out after 15 minutes of inactivity." : reason === "session" ? "Please sign in again." : null);
  const next = params.get("next");
  const safeNext = isSafeNextPath(next) ? next : null;

  useEffect(() => {
    if (params.get("admin_auth") === "success") {
      resetAdminActivityClock();
      router.push(safeNext ?? "/admin/dashboard");
    }
  }, [router, params, safeNext]);

  return (
    <div className="card p-6 shadow-sm sm:p-8">
      <h1 className="text-xl font-semibold tracking-tight">InvoicePulls Admin</h1>
      <p className="mt-1.5 mb-6 text-sm text-muted">Staff only. Sign in with your Google account.</p>
      {error && (
        <p role="alert" className="mb-4 rounded-lg bg-red-soft px-3 py-2 text-sm text-red">
          {error}
        </p>
      )}
      <button
        type="button"
        className="btn w-full justify-center gap-2 py-2"
        onClick={() => {
          clearAdminActivityClock(); // the callback seeds a fresh one
          window.location.href = `/api/admin/login?provider=google${safeNext ? `&next=${encodeURIComponent(safeNext)}` : ""}`;
        }}
      >
        <GoogleMark /> Continue with Google
      </button>
    </div>
  );
}

export default function LoginPage() {
  return (
    <Suspense>
      <LoginContent />
    </Suspense>
  );
}

"use client";

import { useEffect, useState, Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { isSafeNextPath } from "@/lib/paths";

type Factor = { factorId: string; enrolled: boolean; qrCode?: string; secret?: string };

function MfaContent() {
  const searchParams = useSearchParams();
  const nextParam = searchParams.get("next");
  const [factor, setFactor] = useState<Factor | null>(null);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    fetch("/api/admin/mfa")
      .then(async (r) => {
        if (r.status === 401) return void (window.location.href = "/admin/login");
        const d = await r.json();
        if (!r.ok) throw new Error(d.error || "Could not load 2FA");
        setFactor(d);
      })
      .catch((e) => setError(e.message));
  }, []);

  const verify = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!factor) return;
    setLoading(true);
    setError(null);
    const r = await fetch("/api/admin/mfa", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ factorId: factor.factorId, code: code.trim() }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) {
      setError(d.error || "Verification failed");
      setLoading(false);
      return;
    }
    window.location.href = isSafeNextPath(nextParam) ? nextParam : "/admin/dashboard";
  };

  return (
    <div className="w-full max-w-md">
      <div className="card p-8 shadow-sm">
        <h1 className="text-xl font-semibold text-center">Two-step verification</h1>
        <p className="text-sm text-muted text-center mt-1 mb-6">
          {factor && !factor.enrolled
            ? "Scan this QR code with Google Authenticator, Authy or 1Password, then enter the 6-digit code."
            : "Enter the 6-digit code from your authenticator app."}
        </p>

        {error && (
          <div role="alert" className="mb-4 rounded-lg bg-red-soft px-3 py-2 text-sm text-red">
            {error}
          </div>
        )}

        {factor?.qrCode && (
          <div className="mb-4 text-center">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={factor.qrCode} alt="Authenticator QR code" className="w-48 h-48 mx-auto" />
            <p className="text-xs text-muted mt-2 break-all">
              Can&apos;t scan? Key: <code>{factor.secret}</code>
            </p>
          </div>
        )}

        <form onSubmit={verify} className="space-y-4">
          <label className="block text-sm font-medium" htmlFor="mfa-code">
            Code
          </label>
          <input
            id="mfa-code"
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="\d{6}"
            maxLength={6}
            required
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
            className="input w-full tracking-widest text-center text-lg"
          />
          <button
            type="submit"
            disabled={loading || !factor}
            className="btn-primary w-full justify-center py-2"
          >
            {loading ? "Verifying..." : "Verify"}
          </button>
        </form>
      </div>
    </div>
  );
}

export default function AdminMfa() {
  return (
    <Suspense fallback={<div className="min-h-screen flex items-center justify-center">Loading...</div>}>
      <MfaContent />
    </Suspense>
  );
}

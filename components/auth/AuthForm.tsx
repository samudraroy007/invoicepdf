"use client";
import { useActionState, useState, useTransition, type ReactNode } from "react";
import { AlertCircle, CheckCircle2, Eye, EyeOff, LoaderCircle } from "lucide-react";
import { following } from "@/components/leave";
import type { AuthState } from "@/lib/auth";

export type AuthField = { name: string; label: string; type: "text" | "email" | "password"; autoComplete: string; minLength?: number; hint?: string; aside?: ReactNode };

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function check(f: AuthField, v: string): string | null {
  if (!v.trim()) return `Enter your ${f.label.toLowerCase()}.`;
  if (f.type === "email" && !EMAIL.test(v.trim())) return "Enter a valid email address, like name@company.com.";
  if (f.minLength && v.length < f.minLength) return `Use at least ${f.minLength} characters.`;
  return null;
}

/**
 * Fields are checked in the browser first, then the server action runs the real Supabase call and its outcome is
 * shown: an error, a confirmation, or a redirect. The server validates everything again.
 */
export function AuthForm({ fields, submitLabel, action, hidden }: {
  fields: AuthField[]; submitLabel: string; action: (s: AuthState, f: FormData) => Promise<AuthState>; hidden?: Record<string, string>;
}) {
  const [state, run, running] = useActionState(following(action), null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [reveal, setReveal] = useState(false);
  const [starting, start] = useTransition();
  const pending = running || starting;
  const shownErrors = { ...state?.fields, ...Object.fromEntries(Object.entries(errors).filter(([, v]) => v)) };

  // Re-check a field once it already shows an error, so the message clears as soon as it's fixed.
  const recheck = (f: AuthField, v: string) => errors[f.name] && setErrors((e) => ({ ...e, [f.name]: check(f, v) ?? "" }));

  return (
    <form
      noValidate
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        const found = Object.fromEntries(fields.map((f) => [f.name, check(f, String(data.get(f.name) ?? "")) ?? ""]));
        setErrors(found);
        const first = fields.find((f) => found[f.name]);
        if (first) return document.getElementById(first.name)?.focus();
        start(() => run(data));
      }}
    >
      {Object.entries(hidden ?? {}).map(([k, v]) => <input key={k} type="hidden" name={k} value={v} />)}
      {fields.map((f) => {
        const err = shownErrors[f.name];
        const describedBy = [f.hint && !err && `${f.name}-hint`, err && `${f.name}-error`].filter(Boolean).join(" ") || undefined;
        return (
          <div key={f.name}>
            <div className="mb-1.5 flex items-baseline justify-between">
              <label htmlFor={f.name} className="text-sm font-medium">{f.label}</label>
              {f.aside}
            </div>
            <div className="relative">
              <input
                id={f.name} name={f.name} type={f.type === "password" && reveal ? "text" : f.type} autoComplete={f.autoComplete}
                required aria-invalid={err ? true : undefined} aria-describedby={describedBy}
                onChange={(e) => recheck(f, e.target.value)}
                className={`input py-2 ${f.type === "password" ? "pr-10" : ""} ${err ? "border-red" : ""}`}
              />
              {f.type === "password" && (
                <button type="button" onClick={() => setReveal((r) => !r)} aria-label={reveal ? "Hide password" : "Show password"} aria-pressed={reveal}
                  className="absolute top-1/2 right-1 grid size-8 -translate-y-1/2 place-items-center rounded-md text-muted hover:text-ink focus-visible:outline-2 focus-visible:outline-accent">
                  {reveal ? <EyeOff className="size-4" aria-hidden /> : <Eye className="size-4" aria-hidden />}
                </button>
              )}
            </div>
            {f.hint && !err && <p id={`${f.name}-hint`} className="mt-1 text-xs text-muted">{f.hint}</p>}
            {err && <p id={`${f.name}-error`} className="mt-1 text-xs text-red">{err}</p>}
          </div>
        );
      })}
      <button className="btn-primary w-full justify-center py-2" disabled={pending}>
        {pending && <LoaderCircle className="size-4 animate-spin" aria-hidden />} {submitLabel}
      </button>
      {state?.error && (
        <p role="alert" className="flex items-start gap-2 rounded-lg bg-red-soft px-3 py-2 text-sm text-red">
          <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden />{state.error}
        </p>
      )}
      {state?.message && (
        <p role="status" className="flex items-start gap-2 rounded-lg bg-green-soft px-3 py-2 text-sm text-green">
          <CheckCircle2 className="mt-0.5 size-4 shrink-0" aria-hidden />{state.message}
        </p>
      )}
    </form>
  );
}

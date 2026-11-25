"use client";
import { useRouter } from "next/navigation";
import { useState, useTransition, type ReactNode } from "react";
import { Eye, EyeOff, Info, LoaderCircle } from "lucide-react";

export type AuthField = { name: string; label: string; type: "text" | "email" | "password"; autoComplete: string; minLength?: number; hint?: string; aside?: ReactNode };

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function check(f: AuthField, v: string): string | null {
  if (!v.trim()) return `Enter your ${f.label.toLowerCase()}.`;
  if (f.type === "email" && !EMAIL.test(v.trim())) return "Enter a valid email address, like name@company.com.";
  if (f.minLength && v.length < f.minLength) return `Use at least ${f.minLength} characters.`;
  return null;
}

/**
 * Frontend-only form: nothing is sent anywhere yet. Fields are validated in the browser; on a valid submit it
 * either moves to the next screen of the flow or explains that accounts are not connected.
 */
export function AuthForm({ fields, submitLabel, next, notice }: { fields: AuthField[]; submitLabel: string; next?: string; notice?: string }) {
  const router = useRouter();
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [shown, setShown] = useState(false);
  const [reveal, setReveal] = useState(false);
  const [pending, start] = useTransition();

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
        setShown(false);
        const first = fields.find((f) => found[f.name]);
        if (first) return document.getElementById(first.name)?.focus();
        if (next) start(() => router.push(next));
        else setShown(true);
      }}
    >
      {fields.map((f) => {
        const err = errors[f.name];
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
                  className="absolute top-1/2 right-1 grid size-8 -translate-y-1/2 place-items-center rounded-md text-muted hover:text-ink focus-visible:outline-2 focus-visible:outline-violet">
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
      {shown && notice && (
        <p role="status" className="flex items-start gap-2 rounded-lg bg-violet-soft px-3 py-2 text-sm text-violet">
          <Info className="mt-0.5 size-4 shrink-0" aria-hidden />{notice}
        </p>
      )}
    </form>
  );
}

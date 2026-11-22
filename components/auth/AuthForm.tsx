"use client";
import { useRouter } from "next/navigation";
import { useState, type ReactNode } from "react";

export type AuthField = { name: string; label: string; type: "text" | "email" | "password"; autoComplete: string; minLength?: number; hint?: string; aside?: ReactNode };

/**
 * Frontend-only form: nothing is sent anywhere yet. On submit it either moves to the next screen
 * of the flow or explains that accounts are not connected.
 */
export function AuthForm({ fields, submitLabel, next, notice }: { fields: AuthField[]; submitLabel: string; next?: string; notice?: string }) {
  const router = useRouter();
  const [shown, setShown] = useState(false);

  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (next) router.push(next);
        else setShown(true);
      }}
    >
      {fields.map((f) => (
        <div key={f.name}>
          <div className="mb-1.5 flex items-baseline justify-between">
            <label htmlFor={f.name} className="text-sm font-medium">{f.label}</label>
            {f.aside}
          </div>
          <input id={f.name} name={f.name} type={f.type} autoComplete={f.autoComplete} minLength={f.minLength} required className="input py-2" aria-describedby={f.hint ? `${f.name}-hint` : undefined} />
          {f.hint && <p id={`${f.name}-hint`} className="mt-1 text-xs text-muted">{f.hint}</p>}
        </div>
      ))}
      <button className="btn-primary w-full justify-center py-2">{submitLabel}</button>
      {shown && notice && <p role="status" className="rounded-lg bg-violet-soft px-3 py-2 text-sm text-violet">{notice}</p>}
    </form>
  );
}

"use client";
import { useActionState } from "react";
import { AlertCircle, CheckCircle2, LoaderCircle } from "lucide-react";
import { updateProfile } from "@/app/(auth)/actions";

/** Display name is the only profile field users edit; email comes from the account and changes only through Supabase Auth. */
export function ProfileForm({ name, email }: { name: string; email: string }) {
  const [state, save, pending] = useActionState(updateProfile, null);
  const err = state?.fields?.name;
  return (
    <form action={save} className="space-y-4">
      <label className="block text-sm">
        <span className="mb-1.5 block font-medium">Full name</span>
        <input className={`input ${err ? "border-red" : ""}`} name="name" autoComplete="name" defaultValue={name} maxLength={200} required aria-invalid={err ? true : undefined} aria-describedby={err ? "name-error" : undefined} />
        {err && <span id="name-error" className="mt-1 block text-xs text-red">{err}</span>}
      </label>
      <label className="block text-sm">
        <span className="mb-1.5 block font-medium">Email</span>
        <input className="input bg-side text-muted" type="email" value={email} readOnly aria-readonly />
      </label>
      <div className="flex flex-wrap items-center justify-end gap-3">
        {state?.error && <p role="alert" className="mr-auto flex items-center gap-1.5 text-sm text-red"><AlertCircle className="size-4" aria-hidden />{state.error}</p>}
        {state?.message && <p role="status" className="mr-auto flex items-center gap-1.5 text-sm text-green"><CheckCircle2 className="size-4" aria-hidden />{state.message}</p>}
        <button className="btn-primary" disabled={pending}>{pending && <LoaderCircle className="size-4 animate-spin" aria-hidden />} Save profile</button>
      </div>
    </form>
  );
}

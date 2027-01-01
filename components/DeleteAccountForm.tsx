"use client";
import { useActionState } from "react";
import { AlertCircle, LoaderCircle } from "lucide-react";
import { deleteAccount } from "@/app/(auth)/actions";
import { following } from "@/components/leave";

/** Typing the account email is the confirmation; the server checks it against the session user again. */
export function DeleteAccountForm({ email }: { email: string }) {
  const [state, submit, pending] = useActionState(following(deleteAccount), null);
  const err = state?.fields?.confirm;
  return (
    <form action={submit} className="rounded-xl border border-red/40 p-4">
      <div className="font-medium text-red">Delete account</div>
      <p className="mt-1 text-sm text-muted">
        Permanently deletes your account, every uploaded PDF, all extracted data and your export history.
        A paid plan is cancelled, so you won&apos;t be charged again. This can&apos;t be undone.
        Download any exports you want to keep first.
      </p>
      <label className="mt-3 block text-sm">
        <span className="mb-1.5 block font-medium">Type <span className="font-mono">{email}</span> to confirm</span>
        <input className={`input ${err ? "border-red" : ""}`} name="confirm" type="email" autoComplete="off" required
          aria-invalid={err ? true : undefined} aria-describedby={err ? "confirm-error" : undefined} />
        {err && <span id="confirm-error" className="mt-1 block text-xs text-red">{err}</span>}
      </label>
      {state?.error && <p role="alert" className="mt-3 flex items-center gap-1.5 text-sm text-red"><AlertCircle className="size-4" aria-hidden />{state.error}</p>}
      <button className="btn mt-3 text-red" disabled={pending}>{pending && <LoaderCircle className="size-4 animate-spin" aria-hidden />} Delete my account</button>
    </form>
  );
}

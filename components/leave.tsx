"use client";
import type { ReactNode } from "react";
import type { AuthState } from "@/lib/auth";

/** Opens the next page. Finishes only if the browser's Back button restores this page, so the form stays busy until it is gone. */
function leave(to: string) {
  window.location.assign(to);
  return new Promise((done) => window.addEventListener("pageshow", done, { once: true }));
}

/** For useActionState: runs the action, then opens the page it answers with, if any. */
export const following = (action: (s: AuthState, f: FormData) => Promise<AuthState>) => async (s: AuthState, f: FormData): Promise<AuthState> => {
  const state = await action(s, f);
  if (state?.redirect) await leave(state.redirect);
  return state;
};

/** A form whose action always answers with the page to open next. */
export function LeaveForm({ action, className, children }: { action: (f: FormData) => Promise<string>; className?: string; children: ReactNode }) {
  return <form action={async (f) => { await leave(await action(f)); }} className={className}>{children}</form>;
}

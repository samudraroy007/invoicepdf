"use client";
import type { ReactNode } from "react";

/** <details> menu (works without JavaScript) that also closes once a link inside it is followed. */
export function MobileMenu({ summary, children }: { summary: ReactNode; children: ReactNode }) {
  return (
    <details
      className="group relative ml-auto md:hidden"
      onClick={(e) => { if ((e.target as HTMLElement).closest("a")) e.currentTarget.open = false; }}
      onKeyDown={(e) => { if (e.key === "Escape") e.currentTarget.open = false; }}
    >
      {summary}
      {children}
    </details>
  );
}

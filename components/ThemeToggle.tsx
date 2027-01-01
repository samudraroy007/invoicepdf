"use client";
import { SunMoon } from "lucide-react";

/** Switches light and dark. The cookie lets the server render the choice (app/layout.tsx), so pages never flash the other theme. */
export function ThemeToggle({ className = "" }: { className?: string }) {
  const flip = () => {
    const root = document.documentElement;
    const now = root.dataset.theme ?? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
    const next = now === "dark" ? "light" : "dark";
    root.dataset.theme = next;
    document.cookie = `theme=${next}; path=/; max-age=31536000; samesite=lax`;
  };
  return (
    <button type="button" onClick={flip} className={`grid size-9 shrink-0 place-items-center rounded-full bg-panel text-muted transition hover:text-ink ${className}`} aria-label="Switch between light and dark" title="Switch between light and dark">
      <SunMoon className="size-4" aria-hidden />
    </button>
  );
}

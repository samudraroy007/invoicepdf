// Client-safe: imported by the login and 2FA pages as well as the server.
export const ACTIVITY_COOKIE_NAME = "admin-hub-last-activity"; // must match src/hooks/useInactivityLogout.ts
export const INACTIVITY_TIMEOUT_MS = 15 * 60 * 1000;
export const NEXT_COOKIE_NAME = "admin-hub-next";

/** "Return here after login" paths: only our own admin pages, never an open redirect. */
export function isSafeNextPath(value: string | null | undefined): value is string {
  if (!value || !value.startsWith("/admin/") || value.startsWith("/admin/login")) return false;
  return !value.includes("//") && !value.includes("\\");
}

"use client";

import { useCallback, useEffect, useRef, useState } from "react";

const INACTIVITY_TIMEOUT_MS = 15 * 60 * 1000; // 15 minutes
const WARNING_BEFORE_MS = 2 * 60 * 1000; // show warning 2 minutes before logout
const ACTIVITY_STORAGE_KEY = "admin-hub-last-activity";
// Mirror of the last-activity timestamp in a plain cookie so the server-side
// middleware can enforce the same timeout on page loads even when this tab's
// JS timers were throttled, the tab was discarded, or JS is disabled.
const ACTIVITY_COOKIE_NAME = "admin-hub-last-activity";
// Cross-tab storage writes are throttled — other tabs only need a heartbeat.
const STORAGE_TOUCH_THROTTLE_MS = 10 * 1000;
// Backup enforcement poll: browsers throttle setTimeout in hidden tabs, so a
// periodic check guarantees the deadline is enforced even if timers fire late.
const ENFORCEMENT_POLL_MS = 30 * 1000;

type UseInactivityLogoutResult = {
  showWarning: boolean;
  secondsLeft: number;
  staySignedIn: () => void;
  logoutNow: () => void;
};

function readCookieNumber(name: string): number | null {
  try {
    if (typeof document === "undefined") return null;
    const match = document.cookie
      .split("; ")
      .find((c) => c.startsWith(`${name}=`));
    const ms = match ? Number(match.split("=").slice(1).join("=")) : NaN;
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  } catch {
    return null;
  }
}

const readCookieLastActivity = () => readCookieNumber(ACTIVITY_COOKIE_NAME);

// Heartbeats must be in SERVER time: the middleware and check-auth compare
// them against the server clock, so a device clock hours off made every
// reload look idle. The middleware drops its clock in this cookie on each
// page load; the offset from it is applied to every timestamp here.
const SERVER_NOW_COOKIE_NAME = "admin-hub-server-now";
let clockSkewMs = 0;
function serverNow() {
  return Date.now() + clockSkewMs;
}
function syncClockSkew(cookieName = SERVER_NOW_COOKIE_NAME) {
  const server = readCookieNumber(cookieName);
  if (server !== null) clockSkewMs = server - Date.now();
}

function readStorageLastActivity(): number | null {
  try {
    const raw = localStorage.getItem(ACTIVITY_STORAGE_KEY);
    const ms = raw ? Number(raw) : NaN;
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  } catch {
    // Storage may be unavailable (private mode).
    return null;
  }
}

function readLastActivity(): number | null {
  // Login seeds a fresh cookie server-side but cannot touch localStorage, so
  // after a fresh login the cookie is newer than a stale localStorage entry
  // left over from a previous session. Prefer the freshest valid timestamp
  // from either store — otherwise the stale entry instantly (and wrongly)
  // expires the brand-new session right after login.
  const fromStorage = readStorageLastActivity();
  const fromCookie = readCookieLastActivity();
  if (fromStorage !== null && fromCookie !== null) {
    return Math.max(fromStorage, fromCookie);
  }
  return fromStorage ?? fromCookie;
}

function syncActivityStores(now: number) {
  try {
    localStorage.setItem(ACTIVITY_STORAGE_KEY, String(now));
  } catch {
    // Storage may be unavailable (private mode) — ignore.
  }
  writeActivityCookie(now);
}

function clearStoredActivity() {
  try {
    localStorage.removeItem(ACTIVITY_STORAGE_KEY);
  } catch {
    // Storage may be unavailable (private mode) — ignore.
  }
  try {
    document.cookie =
      `${ACTIVITY_COOKIE_NAME}=; Path=/; Max-Age=0; SameSite=Lax`;
  } catch {
    // Cookies may be blocked — ignore.
  }
}

// Fresh login must start a new clock: the login API seeds a fresh cookie but
// cannot clear a stale localStorage entry from a previous session. Call this
// on the client immediately after a successful sign-in, before navigating to
// the dashboard, or the hook below would read the stale entry and log out.
export function resetAdminActivityClock() {
  // The login response just seeded the activity cookie with server time.
  syncClockSkew(ACTIVITY_COOKIE_NAME);
  syncActivityStores(serverNow());
}

export function clearAdminActivityClock() {
  try {
    clearStoredActivity();
  } catch {
    // Never let clock cleanup break logout navigation.
  }
}

function writeActivityCookie(now: number) {
  try {
    // Max-age is deliberately long: expiry is enforced by comparing the
    // timestamp value, not by cookie expiry, so a stale cookie still proves
    // inactivity instead of silently granting a fresh session.
    document.cookie =
      `${ACTIVITY_COOKIE_NAME}=${now}; Path=/; Max-Age=2592000; SameSite=Lax`;
  } catch {
    // Cookies may be blocked — localStorage remains the primary clock.
  }
}

function isExpired(last: number | null, now = serverNow()): boolean {
  return last !== null && now - last >= INACTIVITY_TIMEOUT_MS;
}

export function useInactivityLogout(): UseInactivityLogoutResult {
  const [showWarning, setShowWarning] = useState(false);
  const [secondsLeft, setSecondsLeft] = useState(
    Math.ceil(WARNING_BEFORE_MS / 1000),
  );
  const logoutTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const warningTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const countdownRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const loggingOutRef = useRef(false);
  // Ref mirror of showWarning. The timer effect must NOT depend on the state
  // itself: when the warning fired, the effect re-ran, its cleanup killed the
  // pending logout timer, and resetTimers() restarted the whole clock — so
  // logout could never fire. Callbacks below are identity-stable.
  const showWarningRef = useRef(false);
  const lastTouchRef = useRef(0);

  const setWarning = useCallback((value: boolean) => {
    showWarningRef.current = value;
    setShowWarning(value);
  }, []);

  const clearAllTimers = useCallback(() => {
    if (logoutTimerRef.current) clearTimeout(logoutTimerRef.current);
    if (warningTimerRef.current) clearTimeout(warningTimerRef.current);
    if (countdownRef.current) clearInterval(countdownRef.current);
    logoutTimerRef.current = null;
    warningTimerRef.current = null;
    countdownRef.current = null;
  }, []);

  const logoutNow = useCallback(async () => {
    if (loggingOutRef.current) return;
    loggingOutRef.current = true;
    clearAllTimers();
    // Drop the shared clock now so a subsequent fresh login never inherits
    // this session's (expired) timestamp from localStorage.
    clearStoredActivity();
    try {
      await fetch("/api/admin/logout", { method: "POST" });
    } catch {
      // Even if the API call fails, force redirect to login.
    } finally {
      window.location.href = "/admin/login?reason=inactive";
    }
  }, [clearAllTimers]);

  const startCountdown = useCallback((totalMs: number = WARNING_BEFORE_MS) => {
    if (countdownRef.current) clearInterval(countdownRef.current);
    const deadline = serverNow() + totalMs;
    setSecondsLeft(Math.ceil(totalMs / 1000));
    countdownRef.current = setInterval(() => {
      const remaining = Math.max(0, Math.ceil((deadline - serverNow()) / 1000));
      setSecondsLeft(remaining);
      if (remaining <= 0 && countdownRef.current) {
        clearInterval(countdownRef.current);
        countdownRef.current = null;
      }
    }, 1000);
  }, []);

  const touchStorage = useCallback(() => {
    const now = serverNow();
    if (now - lastTouchRef.current < STORAGE_TOUCH_THROTTLE_MS) return;
    lastTouchRef.current = now;
    try {
      localStorage.setItem(ACTIVITY_STORAGE_KEY, String(now));
    } catch {
      // Storage may be unavailable (private mode) — ignore.
    }
    writeActivityCookie(now);
  }, []);

  const resetTimers = useCallback(() => {
    if (loggingOutRef.current) return;
    clearAllTimers();
    setWarning(false);

    // Warn shortly before the session expires.
    warningTimerRef.current = setTimeout(
      () => {
        setWarning(true);
        startCountdown();
      },
      INACTIVITY_TIMEOUT_MS - WARNING_BEFORE_MS,
    );
    logoutTimerRef.current = setTimeout(() => {
      void logoutNow();
    }, INACTIVITY_TIMEOUT_MS);
  }, [clearAllTimers, logoutNow, startCountdown, setWarning]);

  // Schedule timers from an already-known last-activity timestamp instead of
  // restarting the full clock (used on mount when another tab was recently
  // active — the session must not gain extra time from opening a new tab).
  const scheduleFromLastActivity = useCallback(
    (last: number) => {
      if (loggingOutRef.current) return;
      clearAllTimers();
      const remaining = INACTIVITY_TIMEOUT_MS - (serverNow() - last);
      if (remaining <= 0) {
        void logoutNow();
        return;
      }
      if (remaining <= WARNING_BEFORE_MS) {
        setWarning(true);
        startCountdown(remaining);
      } else {
        setWarning(false);
        warningTimerRef.current = setTimeout(
          () => {
            setWarning(true);
            startCountdown();
          },
          remaining - WARNING_BEFORE_MS,
        );
      }
      logoutTimerRef.current = setTimeout(() => {
        void logoutNow();
      }, remaining);
    },
    [clearAllTimers, logoutNow, startCountdown, setWarning],
  );

  const staySignedIn = useCallback(async () => {
    // Touch the session so Supabase refreshes cookies, then restart the clock.
    try {
      const res = await fetch("/api/admin/check-auth", { cache: "no-store" });
      const data = await res.json().catch(() => ({}));
      if (data?.authenticated === false) {
        // Session already expired server-side (or admin revoked) — an
        // explicit "stay signed in" must not rescue it.
        await logoutNow();
        return;
      }
    } catch {
      // Ignore — timer reset still keeps the UI alive.
    } finally {
      if (!loggingOutRef.current) {
        lastTouchRef.current = 0; // force an immediate cross-tab heartbeat
        touchStorage();
        resetTimers();
      }
    }
  }, [resetTimers, touchStorage, logoutNow]);

  const recordActivity = useCallback(() => {
    // During the warning countdown only an explicit "Stay signed in" counts.
    if (loggingOutRef.current || showWarningRef.current) return;
    // If the deadline already passed while timers were throttled (hidden tab,
    // sleeping laptop), fresh input must NOT rescue the session — enforce it.
    if (isExpired(readLastActivity())) {
      void logoutNow();
      return;
    }
    touchStorage();
    resetTimers();
  }, [resetTimers, touchStorage, logoutNow]);

  // Enforcement check used by visibility/focus/poll handlers: never extends
  // the session, only ends it when the shared timestamp is stale.
  const enforceDeadline = useCallback(() => {
    if (loggingOutRef.current || showWarningRef.current) return;
    if (isExpired(readLastActivity())) {
      void logoutNow();
    }
  }, [logoutNow]);

  useEffect(() => {
    // Respect the shared clock: a reloaded, restored, or discarded tab must
    // NOT mint a fresh session when the user has been idle since yesterday.
    syncClockSkew();
    const existing = readLastActivity();
    if (existing !== null && isExpired(existing)) {
      void logoutNow();
      return;
    }

    if (existing === null) {
      lastTouchRef.current = 0;
      touchStorage();
      resetTimers();
    } else {
      // Fresh timestamp (e.g. active in another tab, or a fresh login cookie
      // newer than a stale localStorage entry) — continue that clock instead
      // of restarting the full timeout, and converge both stores on it so the
      // stale entry can't expire a later mount.
      lastTouchRef.current = serverNow();
      try {
        syncActivityStores(existing);
      } catch {
        /* ignore */
      }
      // Timer subscription setup, not a render cascade — safe in effect.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      scheduleFromLastActivity(existing);
    }

    // Throttle high-frequency events (e.g. mousemove) with rAF.
    let rafId = 0;
    let pending = false;
    const onFrequentActivity = () => {
      if (pending) return;
      pending = true;
      rafId = requestAnimationFrame(() => {
        pending = false;
        recordActivity();
      });
    };
    const onActivity = () => recordActivity();

    const frequentEvents: (keyof WindowEventMap)[] = ["mousemove", "scroll"];
    // NOTE: no "focus" here on purpose. Focus fires when simply returning to
    // a stale tab — treating it as activity overwrote the old timestamp and
    // silently granted a fresh session (the overnight-login bug). Returning
    // to the tab is handled by onFocusReturn below, which only enforces.
    const discreteEvents: (keyof WindowEventMap)[] = [
      "mousedown",
      "keydown",
      "click",
      "touchstart",
      "wheel",
    ];
    frequentEvents.forEach((e) =>
      window.addEventListener(e, onFrequentActivity, { passive: true }),
    );
    discreteEvents.forEach((e) => window.addEventListener(e, onActivity));

    // Keep multiple tabs in sync: activity in one tab resets the clock here.
    const onStorage = (event: StorageEvent) => {
      if (event.key === ACTIVITY_STORAGE_KEY && !loggingOutRef.current) {
        if (showWarningRef.current) return;
        const last = readLastActivity();
        if (isExpired(last)) {
          void logoutNow();
          return;
        }
        if (last !== null) scheduleFromLastActivity(last);
        else resetTimers();
      }
    };
    window.addEventListener("storage", onStorage);

    // Browsers throttle setTimeout in hidden tabs, so the logout timer can
    // fire late. When the tab becomes visible again, enforce the deadline
    // immediately from the shared last-activity timestamp. This must never
    // write activity first — otherwise the stale timestamp is lost.
    const onVisibility = () => {
      if (document.visibilityState !== "visible" || loggingOutRef.current) return;
      enforceDeadline();
    };
    document.addEventListener("visibilitychange", onVisibility);

    // Same enforcement for bfcache restores and window focus (e.g. laptop
    // sleep/wake, Alt+Tab back after hours). Read-only: never touches the
    // clock, so it cannot rescue an expired session.
    const onFocusReturn = () => {
      enforceDeadline();
    };
    window.addEventListener("focus", onFocusReturn);
    window.addEventListener("pageshow", onFocusReturn);

    // Backup poll in case all timers were throttled while hidden.
    const pollId = setInterval(() => {
      enforceDeadline();
    }, ENFORCEMENT_POLL_MS);

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      frequentEvents.forEach((e) =>
        window.removeEventListener(e, onFrequentActivity),
      );
      discreteEvents.forEach((e) =>
        window.removeEventListener(e, onActivity),
      );
      window.removeEventListener("storage", onStorage);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", onFocusReturn);
      window.removeEventListener("pageshow", onFocusReturn);
      clearInterval(pollId);
      clearAllTimers();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return { showWarning, secondsLeft, staySignedIn, logoutNow };
}

export const INACTIVITY_TIMEOUT_MINUTES = INACTIVITY_TIMEOUT_MS / 60000;
export const ADMIN_ACTIVITY_COOKIE_NAME = ACTIVITY_COOKIE_NAME;

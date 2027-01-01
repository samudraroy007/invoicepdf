// Account flows on top of Supabase Auth. Pure over the client passed in, so tests can use a stand-in.
// Every flow reports the real Supabase outcome: nothing is shown as done unless the call succeeded.
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";

export type AuthState = { error?: string; message?: string; fields?: Record<string, string>; redirect?: string } | null;
type Auth = Pick<SupabaseClient, "auth">;

const email = z.string().trim().toLowerCase().pipe(z.email("Enter a valid email address, like name@company.com.")).pipe(z.string().max(254));
const password = z.string().min(8, "Use at least 8 characters.").max(72, "Use at most 72 characters.");
const name = z.string().trim().min(1, "Enter your full name.").max(200, "Use at most 200 characters.");

export const schemas = {
  signup: z.object({ name, email, password }),
  login: z.object({ email, password: z.string().min(1, "Enter your password.") }),
  email: z.object({ email }),
  reset: z.object({ password, confirm: z.string() }).refine((v) => v.password === v.confirm, { path: ["confirm"], message: "The passwords don't match." }),
  profile: z.object({ name }),
};

/** Parses form fields; on failure returns the per-field messages to show next to the inputs. */
export function parse<T extends z.ZodType>(schema: T, form: FormData): { data: z.infer<T> } | { state: AuthState } {
  const r = schema.safeParse(Object.fromEntries(form));
  if (r.success) return { data: r.data };
  const fields: Record<string, string> = {};
  for (const i of r.error.issues) fields[String(i.path[0])] ??= i.message;
  return { state: { fields } };
}

/**
 * Only same-site paths: "//evil.com", "/\evil.com" or "https://…" would turn a redirect into an open redirect. Resolved
 * with the URL parser rather than prefix checks, because it drops tabs/newlines ("/\t/evil.com" means "//evil.com").
 */
export function safeNext(next: unknown, fallback = "/app"): string {
  if (typeof next !== "string" || !next.startsWith("/")) return fallback;
  const base = "http://same-site.invalid";
  try {
    const u = new URL(next, base);
    return u.origin === base ? u.pathname + u.search + u.hash : fallback;
  } catch {
    return fallback;
  }
}

const SENT = "If that address can receive email from us, a link is on its way. It can take a minute; check spam too.";

/** Supabase errors in words a customer can act on. Unknown errors keep Supabase's own message. */
export function explain(e: { code?: string; message: string; status?: number }): string {
  switch (e.code) {
    case "invalid_credentials": return "Incorrect email or password.";
    case "email_not_confirmed": return "Verify your email first: open the link we sent you, or request a new one on the verification page.";
    case "user_already_exists":
    case "email_exists": return "We couldn't create an account with these details. If you already have one, log in or reset your password.";
    case "weak_password": return `That password is too weak. ${e.message}`;
    case "same_password": return "Choose a password different from your current one.";
    case "over_request_rate_limit":
    case "over_email_send_rate_limit": return "Too many attempts. Wait a minute, then try again.";
    case "signup_disabled": return "New sign-ups are currently closed.";
  }
  if (!e.status || e.status >= 500) return "The account service didn't respond. Try again in a moment.";
  return e.message;
}

export async function signUp(sb: Auth, form: FormData, site: string): Promise<AuthState> {
  const p = parse(schemas.signup, form);
  if ("state" in p) return p.state;
  const { data, error } = await sb.auth.signUp({
    email: p.data.email, password: p.data.password,
    options: { data: { full_name: p.data.name }, emailRedirectTo: `${site}/auth/confirm?next=/app` },
  });
  if (error) return { error: explain(error) };
  // Email confirmation off: Supabase signs the user straight in.
  return { redirect: data.session ? "/app" : "/verify-email?sent=1" };
}

export async function logIn(sb: Auth, form: FormData): Promise<AuthState> {
  const p = parse(schemas.login, form);
  if ("state" in p) return p.state;
  const { error } = await sb.auth.signInWithPassword(p.data);
  return error ? { error: explain(error) } : { redirect: safeNext(form.get("next")) };
}

export async function resendVerification(sb: Auth, form: FormData, site: string): Promise<AuthState> {
  const p = parse(schemas.email, form);
  if ("state" in p) return p.state;
  const { error } = await sb.auth.resend({ type: "signup", email: p.data.email, options: { emailRedirectTo: `${site}/auth/confirm?next=/app` } });
  return error ? { error: explain(error) } : { message: SENT };
}

/** Same reply whether or not the account exists, so the form can't be used to discover who has an account. */
export async function requestPasswordReset(sb: Auth, form: FormData, site: string): Promise<AuthState> {
  const p = parse(schemas.email, form);
  if ("state" in p) return p.state;
  const { error } = await sb.auth.resetPasswordForEmail(p.data.email, { redirectTo: `${site}/auth/confirm?next=/reset-password` });
  return error ? { error: explain(error) } : { message: SENT };
}

/** Needs the short-lived session the reset link created; without it the link has expired or was already used. */
export async function setNewPassword(sb: Auth, form: FormData): Promise<AuthState> {
  const p = parse(schemas.reset, form);
  if ("state" in p) return p.state;
  const { data } = await sb.auth.getUser();
  if (!data.user) return { error: "This reset link has expired or was already used. Request a new one." };
  const { error } = await sb.auth.updateUser({ password: p.data.password });
  return error ? { error: explain(error) } : { redirect: "/app/settings?password=updated" };
}

const OTP_TYPES = ["signup", "email", "recovery", "invite", "magiclink", "email_change"] as const;

/** Email links: token_hash (custom email template) or PKCE code (default template). True once a session exists. */
export async function confirmLink(sb: Auth, params: URLSearchParams): Promise<boolean> {
  const code = params.get("code"), tokenHash = params.get("token_hash"), type = params.get("type");
  if (tokenHash && OTP_TYPES.includes(type as (typeof OTP_TYPES)[number]))
    return !(await sb.auth.verifyOtp({ token_hash: tokenHash, type: type as (typeof OTP_TYPES)[number] })).error;
  if (code) return !(await sb.auth.exchangeCodeForSession(code)).error;
  return false;
}

/**
 * OAuth return (/auth/callback): swaps the PKCE code for a session and says where to send the browser. A provider
 * error (e.g. the user cancelled at Google) arrives without a code and lands on the same login notice.
 */
export async function oauthCallback(sb: Auth, params: URLSearchParams): Promise<string> {
  const next = safeNext(params.get("next"));
  const code = params.get("code");
  const failed = code ? (await sb.auth.exchangeCodeForSession(code)).error : null;
  if (code && !failed) return next;
  // The page shows one generic notice, so the server log is the only place the reason survives. Never log the code itself.
  console.error("Google sign-in failed", JSON.stringify(failed
    ? { step: "exchange", code: failed.code, message: failed.message }
    : { step: "provider", code: params.get("error_code") ?? params.get("error"), message: params.get("error_description")?.slice(0, 200) }));
  return `/login?error=oauth${next === "/app" ? "" : `&next=${encodeURIComponent(next)}`}`;
}

// ── Which requests need an account ─────────────────────────────
export type Gate = { kind: "next" } | { kind: "login"; next: string } | { kind: "app" } | { kind: "callback"; code: string } | { kind: "deny"; status: 401 | 503 };

// Webhooks come from the payment provider with no session; they authenticate by signature instead.
/** Routes an API key may call: documents, statements, uploads and exports. Never billing, team, keys or account. */
export const apiKeyPath = (path: string) => /^\/api\/(documents|statements|uploads|export)(\/|$)/.test(path);

const isProtected = (path: string) => path === "/app" || path.startsWith("/app/") || (path.startsWith("/api/") && !path.startsWith("/api/webhooks/"));

/**
 * /app pages and every /api route need a signed-in user. Without Supabase settings: open in development (local
 * single-user workspace), closed in production so a missing variable can never expose the app.
 */
export function gate(path: string, search: string, signedIn: boolean, configured: boolean, production: boolean): Gate {
  // Supabase sends an OAuth return to the Site URL (/) when /auth/callback isn't on its Redirect URLs list. Hand just
  // the code to the callback so the session is still created; nothing else from the URL is carried over.
  const code = path === "/" ? new URLSearchParams(search).get("code") : null;
  if (code) return { kind: "callback", code };
  if (!configured) return production && isProtected(path) ? (path.startsWith("/api/") ? { kind: "deny", status: 503 } : { kind: "login", next: "/app" }) : { kind: "next" };
  if (isProtected(path) && !signedIn) return path.startsWith("/api/") ? { kind: "deny", status: 401 } : { kind: "login", next: path + search };
  if (signedIn && (path === "/login" || path === "/signup")) return { kind: "app" };
  return { kind: "next" };
}

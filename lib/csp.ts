import { SUPABASE_URL } from "./supabase/config.ts";

const RAZORPAY = "https://*.razorpay.com";

/** Content-Security-Policy for one page view: only scripts carrying this request's nonce (and what they load) may run. */
export function csp(nonce: string, dev = process.env.NODE_ENV !== "production"): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'", // React style attributes and Razorpay Checkout
    `img-src 'self' data: blob: ${RAZORPAY}`,
    "font-src 'self'",
    `connect-src 'self' ${SUPABASE_URL} ${RAZORPAY} http://localhost:9000${dev ? " ws:" : ""}`, // 9000: Tally on the customer's own computer
    `frame-src 'self' ${RAZORPAY}`, // 'self': the PDF preview
    "object-src 'none'",
    "base-uri 'self'",
    `form-action 'self' ${RAZORPAY}`,
    "frame-ancestors 'self'",
  ].join("; ");
}

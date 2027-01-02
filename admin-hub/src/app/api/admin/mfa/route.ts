import { NextResponse } from "next/server";
import { currentAdmin } from "@/lib/auth";

// GET: the admin's verified TOTP factor, or a fresh enrollment (QR + secret) if none.
export async function GET() {
  const { admin, supabase } = await currentAdmin({ allowAal1: true });
  if (!admin) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });

  const { data, error } = await supabase.auth.mfa.listFactors();
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  const verified = data.totp.find((f) => f.status === "verified");
  if (verified) return NextResponse.json({ factorId: verified.id, enrolled: true });

  // Drop half-finished enrollments so a fresh QR can be issued.
  for (const f of data.all.filter((f) => f.factor_type === "totp" && f.status !== "verified")) {
    await supabase.auth.mfa.unenroll({ factorId: f.id });
  }
  const { data: enrolled, error: enrollError } = await supabase.auth.mfa.enroll({ factorType: "totp", friendlyName: "InvoicePulls Admin" });
  if (enrollError) return NextResponse.json({ error: enrollError.message }, { status: 500 });
  return NextResponse.json({ factorId: enrolled.id, enrolled: false, qrCode: enrolled.totp.qr_code, secret: enrolled.totp.secret });
}

// POST { factorId, code }: verifies the 6-digit code; success upgrades the session cookie to aal2.
export async function POST(request: Request) {
  const { admin, supabase } = await currentAdmin({ allowAal1: true });
  if (!admin) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });

  const { factorId, code } = (await request.json().catch(() => null)) ?? {};
  if (typeof factorId !== "string" || typeof code !== "string" || !/^\d{6}$/.test(code)) {
    return NextResponse.json({ error: "Enter the 6-digit code from your authenticator app" }, { status: 400 });
  }
  const { error } = await supabase.auth.mfa.challengeAndVerify({ factorId, code });
  if (error) return NextResponse.json({ error: "Invalid or expired code" }, { status: 401 });
  return NextResponse.json({ success: true });
}

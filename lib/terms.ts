// The record that a person accepted the Terms and confirmed they are 18 or older. Asked once after sign-in, whichever
// way they signed in, and again when BRAND.legal.updated changes.
import "server-only";
import { BRAND } from "./brand.ts";
import { billed, workspaceDb } from "./owner.ts";
import { toRepoError } from "./repo/errors.ts";

export const TERMS_VERSION = BRAND.legal.updated;

export async function hasAcceptedTerms(userId: string): Promise<boolean> {
  if (!billed()) return true; // local store: no profiles to record it in
  const { data, error } = await workspaceDb.client().from("profiles").select("terms_version").eq("user_id", userId).limit(1);
  if (error) {
    console.error("[terms] acceptance could not be read"); // a database problem must not lock customers out of their data
    return true;
  }
  return (data as { terms_version: string | null }[])[0]?.terms_version === TERMS_VERSION;
}

export async function recordTermsAccepted(userId: string): Promise<void> {
  const { data, error } = await workspaceDb.client().from("profiles")
    .update({ terms_version: TERMS_VERSION, terms_accepted_at: new Date().toISOString() }).eq("user_id", userId).select("user_id");
  if (error) throw toRepoError("accept_terms", error);
  if (!(data as unknown[]).length) throw new Error("no profile row");
}

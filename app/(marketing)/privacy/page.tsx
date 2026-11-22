import type { Metadata } from "next";
import { LegalPage } from "@/components/marketing/LegalPage";
import { BRAND } from "@/lib/brand";

export const metadata: Metadata = { title: "Privacy policy" };

export default function PrivacyPage() {
  return (
    <LegalPage title="Privacy policy">
      <section><h2>What we process</h2><p>The invoice PDFs you upload, the data extracted from them, any corrections you make, and the account details you give us.</p></section>
      <section><h2>How uploaded documents are used</h2><p>{BRAND.name} uses your documents only to extract invoice data for you. When AI extraction is enabled, a PDF is sent to our AI provider to perform the extraction.</p></section>
      <section><h2>Deleting your data</h2><p>You can delete a document and its PDF from the Documents screen at any time.</p></section>
      <section><h2>Contact</h2><p>Privacy questions: {BRAND.supportEmail}</p></section>
    </LegalPage>
  );
}

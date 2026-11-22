import type { Metadata } from "next";
import { LegalPage } from "@/components/marketing/LegalPage";
import { BRAND } from "@/lib/brand";

export const metadata: Metadata = { title: "Terms of service" };

export default function TermsPage() {
  return (
    <LegalPage title="Terms of service">
      <section><h2>The service</h2><p>{BRAND.name} extracts data from supplier invoice PDFs and exports it to Excel and CSV.</p></section>
      <section><h2>Your responsibility to review</h2><p>Automated extraction can make mistakes. Flagged fields are highlighted, but you are responsible for checking extracted data before relying on it.</p></section>
      <section><h2>Your content</h2><p>You keep ownership of the documents you upload and must have the right to upload them.</p></section>
      <section><h2>Contact</h2><p>{BRAND.supportEmail}</p></section>
    </LegalPage>
  );
}

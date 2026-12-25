import type { Metadata } from "next";
import { LegalPage } from "@/components/marketing/LegalPage";
import { BRAND } from "@/lib/brand";

export const metadata: Metadata = { title: "Accessibility statement", description: `How ${BRAND.name} works with keyboards, screen readers and other assistive technology, and how to report a problem.` };

/** Say only what has been checked. Update this page when the checks or the known gaps change. */
export default function AccessibilityPage() {
  const { name, supportEmail: email } = BRAND;
  return (
    <LegalPage title="Accessibility statement">
      <section>
        <p>We want everyone to be able to use {name}, including people who use a keyboard, a screen reader, magnification or other assistive technology. We aim to meet the Web Content Accessibility Guidelines (WCAG) 2.2 at level AA. We do not claim full conformance yet.</p>
      </section>
      <section><h2>What we do</h2>
        <ul>
          <li>Text and button colours are chosen to meet the AA contrast ratio of 4.5 to 1.</li>
          <li>Pages have headings, landmarks and a link that skips to the main content.</li>
          <li>Form fields and icon buttons have labels that screen readers can announce, and errors are written in text, not shown by colour alone.</li>
          <li>Moving effects are reduced when your device asks for less motion.</li>
        </ul>
      </section>
      <section><h2>How we check</h2>
        <p>We review our own pages with automated tools and by reading the code. We have not had an independent audit, or a full test by people who use assistive technology.</p>
      </section>
      <section><h2>Known gaps</h2>
        <ul>
          <li>The PDF preview shows the file you uploaded. Scanned invoices are images, so a screen reader may not be able to read them. The extracted values next to the preview are normal text fields.</li>
          <li>Payment windows are provided by Razorpay, and we do not control how accessible they are.</li>
        </ul>
      </section>
      <section><h2>Tell us about a problem</h2>
        <p>Email <a href={`mailto:${email}`}>{email}</a> with the page and what went wrong. We aim to reply within 5 working days, and we can give you the information another way while we fix it.</p>
      </section>
    </LegalPage>
  );
}

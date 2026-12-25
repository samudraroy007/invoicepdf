import type { Metadata } from "next";
import { LegalPage } from "@/components/marketing/LegalPage";
import { BRAND } from "@/lib/brand";
import { RETENTION_SUMMARY } from "@/lib/pricing";

export const metadata: Metadata = { title: "Data processing addendum", description: `How ${BRAND.name} processes personal data in your invoices on your behalf.` };

export default function DpaPage() {
  const { name, supportEmail: email, legal } = BRAND;
  return (
    <LegalPage title="Data processing addendum">
      <section>
        <p>This Data processing addendum (&quot;DPA&quot;) forms part of the <a href="/terms">Terms of service</a> between you (the &quot;Customer&quot;) and {legal.entity} (&quot;{name}&quot;). It applies when {name} processes personal data contained in Customer content on the Customer&apos;s behalf. It is designed to meet Article 28 of the GDPR and UK GDPR and similar laws. If this DPA conflicts with the Terms, this DPA wins for personal data.</p>
      </section>

      <section><h2>1. Roles and scope</h2>
        <ul>
          <li>The Customer is the controller, and {name} is the processor.</li>
          <li><strong>Subject matter and purpose:</strong> extracting, storing, displaying and exporting invoice data for the Customer.</li>
          <li><strong>Duration:</strong> for as long as the Customer&apos;s account exists, plus the deletion period in section 8.</li>
          <li><strong>Data subjects:</strong> people named in invoices, such as supplier and customer contacts, and the Customer&apos;s users.</li>
          <li><strong>Personal data:</strong> names, business contact details, addresses, tax ids, bank or payment details printed on invoices, and transaction details. The Customer should not upload special-category data.</li>
        </ul>
      </section>

      <section><h2>2. Processing on instructions</h2>
        <p>{name} processes personal data only on the Customer&apos;s documented instructions. These are the Terms, this DPA, and the Customer&apos;s use of the Service. {name} will tell the Customer if it believes an instruction breaks data protection law, unless the law forbids it. {name} does not sell the data, does not use it for its own purposes, and does not use it, or let any sub-processor use it, to train AI models.</p>
      </section>

      <section><h2>3. Confidentiality</h2>
        <p>Everyone authorized to process the data is bound by confidentiality and has access only where needed to run or support the Service.</p>
      </section>

      <section><h2>4. Security</h2>
        <p>{name} maintains appropriate technical and organizational measures, including:</p>
        <ul>
          <li>encryption in transit (TLS) and at rest;</li>
          <li>private file storage with no public links, and per-account access controls enforced in the database;</li>
          <li>server-side secrets that never reach the browser, least-privilege access, and logs that exclude document contents;</li>
          <li>AI processing only through providers and settings that neither store requests for training nor train on them;</li>
          <li>backups handled by our infrastructure providers, and regular review of these measures.</li>
        </ul>
      </section>

      <section><h2>5. Sub-processors</h2>
        <p>The Customer authorizes the sub-processors listed in the <a href="/privacy">Privacy policy</a>. {name} will give at least 15 days&apos; notice of a new sub-processor, by updating that list and emailing account owners. The Customer may object on reasonable data protection grounds. If the objection cannot be resolved, the Customer may close its account and receive a pro-rata refund of prepaid fees. {name} imposes data protection terms on each sub-processor that are at least as protective as this DPA, and remains responsible for their performance.</p>
      </section>

      <section><h2>6. Assistance</h2>
        <p>Taking into account the nature of the processing, {name} will help the Customer respond to data subject requests (the Service lets the Customer view, correct, export and delete data itself), and with security, breach notification, impact assessments and consultations with regulators.</p>
      </section>

      <section><h2>7. Personal data breaches</h2>
        <p>{name} will notify the Customer without undue delay, and in any case within 72 hours, after becoming aware of a breach affecting Customer personal data. The notice will say what is known about the breach, its likely effects and the measures taken. {name} will update the Customer as more is learned.</p>
      </section>

      <section><h2>8. Deletion and return</h2>
        <p>{name} deletes each document (the PDF and its extracted data) automatically after a period set by the Customer&apos;s plan ({RETENTION_SUMMARY}), unless the Customer is on a paid plan and chooses to keep it longer, which restarts that period from that moment. The Customer can also export its data at any time and delete documents or its whole account in the app. Deletion removes the data from live systems immediately. Backup copies held by sub-processors are overwritten within their backup cycle, normally within 30 days, unless the law requires them to be kept.</p>
      </section>

      <section><h2>9. Audits</h2>
        <p>{name} will make available the information reasonably needed to show compliance with this DPA, including answers to reasonable security questionnaires once a year. Where that is not enough, the Customer may carry out an audit, at its own cost, with 30 days&apos; notice, during business hours and under confidentiality, no more than once a year.</p>
      </section>

      <section><h2>10. International transfers</h2>
        <p>Where personal data is transferred from the EEA, UK or Switzerland to a country without an adequacy decision, the parties agree to the European Commission&apos;s Standard Contractual Clauses (Module 2, or Module 3 for sub-processors) and the UK International Data Transfer Addendum, which are incorporated by reference.</p>
      </section>

      <section><h2>11. Liability</h2>
        <p>Each party&apos;s liability under this DPA is subject to the limitations in the Terms, to the extent the law allows.</p>
      </section>

      <section><h2>Contact</h2>
        <p>{legal.entity}, {legal.address}. Data protection contact: <a href={`mailto:${email}`}>{email}</a></p>
      </section>
    </LegalPage>
  );
}

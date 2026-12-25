import type { Metadata } from "next";
import { LegalPage } from "@/components/marketing/LegalPage";
import { BRAND } from "@/lib/brand";
import { RETENTION_SUMMARY } from "@/lib/pricing";

export const metadata: Metadata = { title: "Privacy policy", description: `What ${BRAND.name} collects, why, how long it is kept, who it is shared with and your rights.` };

/** Keep in step with the providers the code actually calls (lib/extract.ts, lib/supabase, netlify.toml). */
const SUBPROCESSORS = [
  ["Supabase", "Database, sign-in and encrypted file storage"],
  ["Google", "Sign-in with your Google account"],
  ["Netlify", "Website and app hosting, background processing"],
  ["Google (Gemini API, paid tier)", "AI extraction of invoice data. Paid-tier content is not used to train models"],
  ["OpenRouter, routed only to providers that do not store or train on requests", "Backup AI extraction, used only when enabled"],
  ["Razorpay", "Payments and subscriptions for paid plans"],
  ["Postmark", "Receives the invoices you email in, only if you use an email address from us"],
] as const;

export default function PrivacyPage() {
  const { name, supportEmail: email, legal } = BRAND;
  return (
    <LegalPage title="Privacy policy">
      <section>
        <p>This policy explains how {legal.entity} (&quot;{name}&quot;, &quot;we&quot;) handles personal data when you visit our website or use our app. In short: we use your data to run the Service, we never sell it, and we never let it be used to train AI models.</p>
      </section>

      <section><h2>1. Our role</h2>
        <p>We are the <strong>controller</strong> of your account data and website usage data. For the content you upload (invoices, the data extracted from them and your corrections), we act as a <strong>processor</strong> on your behalf, under our <a href="/dpa">Data processing addendum</a>. If an invoice contains someone else&apos;s personal data, such as a supplier contact, you decide why it is processed, and that person should contact you first.</p>
      </section>

      <section><h2>2. What we collect</h2>
        <ul>
          <li><strong>Account data:</strong> name, email address, password (stored only as a secure hash by our sign-in provider), or your basic Google profile if you sign in with Google.</li>
          <li><strong>Your content:</strong> the PDFs and photos you upload or email in, the data we extract, your edits, your export history and the account you choose for each supplier. Spreadsheets you open in the cleaner are processed in memory and not stored.</li>
          <li><strong>Usage and technical data:</strong> pages processed for usage limits, IP address, browser type, and security and error logs. To stop abuse we count requests per minute, using your account id or a scrambled form of your IP address. Our logs record ids, counts and statuses, never document contents.</li>
          <li><strong>Billing data:</strong> plan, billing country and payment status. Card details are handled by our payment processor, never by us.</li>
          <li><strong>Consent record:</strong> when you accepted our Terms and which version.</li>
          <li><strong>Messages</strong> you send us.</li>
        </ul>
      </section>

      <section><h2>3. Why we use it and our legal bases</h2>
        <ul>
          <li>To provide the Service: create your account, extract, store and export your data (performance of our contract with you).</li>
          <li>To keep the Service secure, prevent abuse, enforce limits and fix problems (our legitimate interests).</li>
          <li>To send essential emails: verification, password reset, security and service notices (contract and legitimate interests). We do not send marketing email without your consent.</li>
          <li>To meet legal, tax and accounting obligations (legal obligation).</li>
        </ul>
      </section>

      <section><h2>4. AI processing</h2>
        <p>To extract invoice data, we send the PDF, or its text, to an AI provider. We only use providers and settings under which <strong>your content is not stored for training and is not used to train or improve AI models</strong>. Free AI tiers that may do so are disabled in our production service. AI output is reviewed by you. We do not use it to make decisions about you that have legal or similarly significant effects.</p>
      </section>

      <section><h2>5. Who we share data with</h2>
        <p>We share personal data only with the service providers (sub-processors) below, only to run the Service, and under contracts that protect it:</p>
        <ul>{SUBPROCESSORS.map(([who, what]) => <li key={who}><strong>{who}:</strong> {what}</li>)}</ul>
        <p>If you connect Xero, QuickBooks or a webhook address, we send your invoice data there on your instruction. You can disconnect them in Settings at any time.</p>
        <p>We may also disclose data when the law requires it, to protect rights and safety, or to a successor in a merger or acquisition, which must honour this policy. <strong>We do not sell or rent personal data</strong>, and we do not share it for cross-context behavioural advertising.</p>
      </section>

      <section><h2>6. Cookies</h2>
        <p>We use only strictly necessary cookies, to keep you signed in and secure. We use no advertising or analytics cookies and no third-party trackers, so we do not ask for cookie consent. If that ever changes, we will ask first.</p>
      </section>

      <section><h2>7. How long we keep data</h2>
        <ul>
          <li><strong>Documents are kept for a set time that depends on your plan:</strong> {RETENTION_SUMMARY}. Each uploaded PDF and its extracted data are then permanently deleted automatically. On a paid plan you can choose to keep a document longer, which restarts that period from that moment. You can delete it sooner at any time.</li>
          <li>Your export history (dates, formats and which documents were included) and the account you chose for each supplier are kept until you delete your account. Exported files live only on your own device.</li>
          <li>When a document or your account is deleted, it is removed from our live systems straight away. Copies in our providers&apos; encrypted backups are overwritten within their backup cycle, normally within 30 days.</li>
          <li>Security logs are kept for up to 90 days. Billing records are kept for as long as tax law requires, with your account link removed.</li>
        </ul>
      </section>

      <section><h2>8. Security</h2>
        <p>Data is encrypted in transit (HTTPS) and at rest. Files are kept in private storage that is never publicly addressable. Database access is limited per account, and staff access is limited to what is needed to run and support the Service.</p>
        <p>If a breach affects your personal data, we will tell you and the authorities the law names, including the Data Protection Board of India, without delay. Where the law sets a deadline, such as 72 hours under the GDPR, we will meet it.</p>
      </section>

      <section><h2>9. International transfers</h2>
        <p>Our providers may process data outside your country. Where the law requires, we rely on appropriate safeguards such as the European Commission&apos;s Standard Contractual Clauses and the UK addendum.</p>
      </section>

      <section><h2>10. Your rights</h2>
        <p>Depending on where you live (including under the GDPR, the UK GDPR, India&apos;s DPDP Act and US state laws such as the CCPA), you can ask to access, correct, delete or export your personal data, object to or restrict processing, withdraw consent, and nominate someone to act for you. You can delete your account and all of its data yourself in <strong>Settings → Your data → Delete account</strong>, and download a copy with <strong>Settings → Your data → Download my data</strong>. For anything else, email <a href={`mailto:${email}`}>{email}</a>. We reply within 30 days and will not treat you differently for using your rights. You can also complain to your local data protection authority.</p>
      </section>

      <section><h2>11. Children</h2>
        <p>The Service is for business use and is not directed to anyone under 18. We do not knowingly collect children&apos;s data.</p>
      </section>

      <section><h2>12. Changes</h2>
        <p>We will post changes here and update the date above. For material changes, we will tell you by email or in the app before they take effect.</p>
      </section>

      <section><h2>Contact</h2>
        <p>{legal.entity}, {legal.address}. Privacy questions and requests: <a href={`mailto:${email}`}>{email}</a></p>
        <p>Grievance officer (India): {legal.grievanceOfficer}, at the same email address. We confirm complaints within 24 hours and answer them within 15 days.</p>
      </section>
    </LegalPage>
  );
}

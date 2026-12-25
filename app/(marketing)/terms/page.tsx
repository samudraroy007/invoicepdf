import type { Metadata } from "next";
import { LegalPage } from "@/components/marketing/LegalPage";
import { BRAND } from "@/lib/brand";
import { RETENTION_SUMMARY } from "@/lib/pricing";

export const metadata: Metadata = { title: "Terms of service", description: `The agreement between you and ${BRAND.name}: accounts, payments, cancellation and acceptable use.` };

export default function TermsPage() {
  const { name, supportEmail: email, legal } = BRAND;
  return (
    <LegalPage title="Terms of service">
      <section>
        <p>These terms are an agreement between you and {legal.entity} (&quot;{name}&quot;, &quot;we&quot;, &quot;us&quot;) and govern your use of the {name} website, app and related services (the &quot;Service&quot;). By creating an account or using the Service you accept these terms. If you use the Service for an organization, you accept them on its behalf and confirm you have authority to do so; &quot;you&quot; then means that organization.</p>
      </section>

      <section><h2>1. The Service</h2>
        <p>{name} extracts data from invoice PDFs, lets you review and correct it, and exports it to Excel and CSV. It also offers a spreadsheet cleaner. We may change, add or remove features. If we remove a material paid feature, we will tell you in advance.</p>
      </section>

      <section><h2>2. Eligibility and accounts</h2>
        <ul>
          <li>You must be at least 18 and able to form a binding contract. Individuals and businesses can both use the Service.</li>
          <li>Give accurate account details and keep your password secure. You are responsible for everything done under your account. Tell us at <a href={`mailto:${email}`}>{email}</a> if you suspect unauthorized access.</li>
          <li>One person per login. Do not share accounts.</li>
        </ul>
      </section>

      <section><h2>3. Your content</h2>
        <p>&quot;Your content&quot; means the files you upload, the data extracted from them and your corrections. You keep all rights to it. You give us a limited licence to host, copy, process and transmit your content only to provide the Service to you, including sending it to the sub-processors named in our <a href="/privacy">Privacy policy</a>. We do not sell your content, and neither we nor our AI providers use it to train AI models.</p>
        <p>You confirm that you have the rights and any notices or consents needed to upload your content and have us process it, including any personal data of third parties that appears in invoices. Where your content includes personal data, our <a href="/dpa">Data processing addendum</a> forms part of these terms.</p>
      </section>

      <section><h2>4. Automated extraction: check before you rely on it</h2>
        <p>Extraction is automated and can be wrong or incomplete. Flagged fields are highlighted to help you, but unflagged values can also be wrong. <strong>You are responsible for reviewing extracted data before you use it</strong> for bookkeeping, payments, tax filings or any other purpose. {name} is a data-entry tool. It does not give accounting, tax, legal or financial advice.</p>
      </section>

      <section><h2>5. Acceptable use</h2>
        <p>You must not:</p>
        <ul>
          <li>upload content that is unlawful, that you have no right to share, or that contains malware;</li>
          <li>use the Service to commit fraud, for example to create or alter invoices to deceive anyone;</li>
          <li>try to access other users&apos; data, probe or break our security, or get around usage limits;</li>
          <li>overload the Service, or scrape or access it by automated means except through features we provide for that;</li>
          <li>copy, resell or reverse engineer the Service, or use it to build a competing product.</li>
        </ul>
      </section>

      <section><h2>Copyright complaints</h2>
        <p>Files you upload are private to your workspace, and we do not publish them. If you believe content on our Service infringes your copyright, email <a href={`mailto:${email}`}>{email}</a> with &quot;Copyright&quot; in the subject. Include the work, where the content is, your contact details, a statement that you believe in good faith that the use is not authorized, a statement under penalty of perjury that your notice is accurate and that you are the owner or may act for them, and your signature. We remove infringing content, tell the person who uploaded it, who may send a counter-notice, and close the accounts of repeat infringers.</p>
      </section>

      <section><h2>6. Plans, fees and payment</h2>
        <p>Some features are free and others require a paid plan. Prices are shown before you buy and may vary by region. Payments are processed by Razorpay; we do not see or store your full card details.</p>
        <p><strong>Automatic renewal.</strong> Paid plans are subscriptions, billed monthly or yearly. When you subscribe, you authorize us, through Razorpay, to charge your chosen payment method at the start of each new period at the then-current price for your plan, until you cancel. Each renewal is for the same period as the one before.</p>
        <p><strong>How to cancel.</strong> Cancel anytime in one click from <strong>Plan and billing → Manage subscription → Cancel plan</strong> in the app, or by emailing <a href={`mailto:${email}`}>{email}</a>. Cancellation stops all future charges. You keep your paid plan until the end of the period you already paid for; it then ends and is not renewed. Refunds are covered by our <a href="/refund">Refund and cancellation policy</a>.</p>
        <p>We may change prices for future periods with at least 30 days&apos; notice, and you can cancel before the new price applies. If a renewal payment fails, Razorpay retries it for a short time and your plan stays active meanwhile; if it still fails, the plan ends and your account returns to the free allowance.</p>
        <p>Free plans, trials and beta features are provided as they are and may change or end at any time.</p>
      </section>

      <section><h2>7. Our intellectual property</h2>
        <p>We own the Service, its software, design and brand. These terms give you a non-exclusive, non-transferable right to use it while your account is active. If you send us feedback, we may use it without any obligation to you.</p>
      </section>

      <section><h2>8. Automatic deletion</h2>
        <p>To limit how much of your data we hold, each document (the PDF and its extracted data) is <strong>permanently deleted after a period that depends on your plan</strong> ({RETENTION_SUMMARY}), unless you are on a paid plan and choose to keep it longer in the app. Keeping it restarts that period from that moment. The app shows how long each document has left. Deleted documents cannot be recovered. You are responsible for exporting or keeping your own copies of anything you need, and we are not liable for data deleted under this section.</p>
      </section>

      <section><h2>9. Privacy and security</h2>
        <p>Our <a href="/privacy">Privacy policy</a> explains how we handle personal data. We use reasonable technical and organizational measures to protect your content, as described in the <a href="/dpa">Data processing addendum</a>. No system is perfectly secure. Keep your own copies of important records and exports.</p>
      </section>

      <section><h2>10. Suspension, termination and deleting your account</h2>
        <p>You can stop using the Service at any time. You can permanently delete your account and all of its content from <strong>Settings → Your data → Delete account</strong>. We may suspend or close your account if you seriously or repeatedly breach these terms, if you fail to pay, or if the law requires it. Where reasonable, we will give notice first. When an account is deleted, its content is permanently erased and cannot be recovered, so download any exports you need first. Sections 3 (second paragraph), 4, 8 and 11 to 15 continue after termination.</p>
      </section>

      <section><h2>11. Disclaimer</h2>
        <p>To the extent the law allows, the Service is provided &quot;as is&quot; and &quot;as available&quot;, without warranties of any kind, express or implied, including merchantability, fitness for a particular purpose, accuracy and non-infringement. We do not promise that the Service will be uninterrupted or error-free, or that extracted data will be accurate.</p>
      </section>

      <section><h2>12. Limitation of liability</h2>
        <p>To the extent the law allows: (a) neither party is liable for indirect, incidental, special, consequential or punitive damages, or for lost profits, revenue, data or goodwill; and (b) our total liability arising out of or relating to the Service or these terms is limited to the greater of the amounts you paid us in the 12 months before the claim arose and USD 100. These limits do not apply to liability that cannot be limited by law, such as liability for fraud, gross negligence or wilful misconduct.</p>
      </section>

      <section><h2>13. Indemnity</h2>
        <p>You will defend and indemnify us against third-party claims, and the resulting losses and costs, that arise from your content or from your breach of these terms or of the law.</p>
      </section>

      <section><h2>14. Changes to these terms</h2>
        <p>We may update these terms. For material changes, we will tell you by email or in the app at least 15 days before they take effect. If you keep using the Service after that, you accept the new terms. If you do not agree, delete your account before the change takes effect.</p>
      </section>

      <section><h2>15. General</h2>
        <p>These terms are governed by the laws of {legal.jurisdiction}, excluding its conflict-of-law rules. The courts there have exclusive jurisdiction, except that either party may seek urgent injunctive relief in any competent court. If any part of these terms is unenforceable, the rest still applies. If we do not enforce a right, we have not waived it. You may not transfer these terms without our consent. We may transfer them as part of a merger, acquisition or sale of assets. Neither party is liable for delays caused by events beyond its reasonable control. These terms, the Privacy policy and the DPA are the entire agreement between us about the Service.</p>
      </section>

      <section><h2>Contact</h2>
        <p>{legal.entity}, {legal.address}. Email: <a href={`mailto:${email}`}>{email}</a></p>
      </section>
    </LegalPage>
  );
}

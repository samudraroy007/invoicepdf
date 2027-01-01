import type { Metadata } from "next";
import { BRAND } from "@/lib/brand";

export const metadata: Metadata = { title: "Contact us", description: `How to reach ${BRAND.name}: email, business address and grievance officer.` };

export default function ContactPage() {
  const { name, supportEmail: email, legal } = BRAND;
  return (
    <article className="mx-auto max-w-3xl px-4 py-16 sm:px-6">
      <h1 className="text-3xl font-semibold tracking-tight">Contact us</h1>
      <p className="mt-4 text-muted">Questions about {name}, your plan, a payment or a refund? Email us.</p>
      <dl className="card mt-8 grid gap-4 p-6 text-sm sm:grid-cols-[160px_1fr]">
        <dt className="font-medium">Email</dt>
        <dd><a href={`mailto:${email}`} className="text-accent underline">{email}</a></dd>
        <dt className="font-medium">Business name</dt>
        <dd className="text-muted">{legal.entity}</dd>
        <dt className="font-medium">Address</dt>
        <dd className="text-muted">{legal.address}</dd>
        <dt className="font-medium">Grievance officer</dt>
        <dd className="text-muted">{legal.grievanceOfficer}. For complaints about your data, email the address above with &quot;Grievance&quot; in the subject. We confirm within 24 hours and answer within 15 days.</dd>
      </dl>
    </article>
  );
}

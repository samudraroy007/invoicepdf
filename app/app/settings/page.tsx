import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { CreditCard, Database, KeyRound, SlidersHorizontal, UserRound } from "lucide-react";
import { PageHeader, PreviewNote } from "@/components/ui";
import { MOCK_PROFILE, MOCK_SUBSCRIPTION } from "@/lib/placeholders";
import { PLANS } from "@/lib/pricing";

export const metadata: Metadata = { title: "Settings" };

/** `later`: the section needs accounts, so its controls are rendered disabled and labelled as such. */
function Section({ icon: Icon, title, description, later = false, children }: { icon: typeof UserRound; title: string; description: string; later?: boolean; children: ReactNode }) {
  return (
    <section className="card grid gap-6 p-5 md:grid-cols-[240px_1fr] md:p-6" aria-labelledby={`s-${title}`}>
      <div>
        <h2 id={`s-${title}`} className="flex items-center gap-2 font-semibold"><Icon className="size-4 text-muted" aria-hidden /> {title}</h2>
        <p className="mt-1 text-sm text-muted">{description}</p>
        {later && <span className="mt-2 inline-block rounded-full bg-side px-2.5 py-0.5 text-xs font-medium text-muted">Available when accounts launch</span>}
      </div>
      {later ? <fieldset disabled className="min-w-0 space-y-4 opacity-70">{children}</fieldset> : <div className="space-y-4">{children}</div>}
    </section>
  );
}

const Field = ({ label, children }: { label: string; children: ReactNode }) => (
  <label className="block text-sm">
    <span className="mb-1.5 block font-medium">{label}</span>
    {children}
  </label>
);

export default function SettingsPage() {
  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <PageHeader title="Settings" description="Manage your profile, preferences and plan." />
      <PreviewNote>Accounts are not connected yet, so profile, preferences and security settings can&apos;t be saved. They are shown disabled until accounts launch.</PreviewNote>

      <Section icon={UserRound} title="Profile" description="Your name and contact details." later>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Full name"><input className="input" name="name" autoComplete="name" defaultValue={MOCK_PROFILE.name} /></Field>
          <Field label="Company"><input className="input" name="company" autoComplete="organization" defaultValue={MOCK_PROFILE.company} /></Field>
        </div>
        <Field label="Email"><input className="input" type="email" name="email" autoComplete="email" defaultValue={MOCK_PROFILE.email} /></Field>
        <div className="flex justify-end"><button type="button" className="btn-primary">Save profile</button></div>
      </Section>

      <Section icon={SlidersHorizontal} title="Preferences" description="Defaults for exports and how values are shown." later>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Default export format">
            <select className="input" name="format" defaultValue="xlsx">
              <option value="xlsx">Excel (.xlsx)</option>
              <option value="csv">CSV</option>
            </select>
          </Field>
          <Field label="Date format">
            <select className="input" name="dateFormat" defaultValue="iso">
              <option value="iso">2026-10-14 (ISO)</option>
              <option value="dmy">14/10/2026</option>
              <option value="mdy">10/14/2026</option>
            </select>
          </Field>
        </div>
        <label className="flex items-start gap-3 text-sm">
          <input type="checkbox" className="mt-0.5 accent-violet" defaultChecked name="notify" />
          <span><span className="font-medium">Email me when a batch finishes</span><span className="block text-muted">Sent once all documents in an upload are processed.</span></span>
        </label>
        <div className="flex justify-end"><button type="button" className="btn-primary">Save preferences</button></div>
      </Section>

      <Section icon={KeyRound} title="Security" description="Password and sign-in." later>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Current password"><input className="input" type="password" name="current" autoComplete="current-password" /></Field>
          <Field label="New password"><input className="input" type="password" name="new" autoComplete="new-password" /></Field>
        </div>
        <div className="flex justify-end"><button type="button" className="btn-primary">Change password</button></div>
      </Section>

      <Section icon={Database} title="Your data" description="Documents and exports stored by this workspace.">
        <p className="text-sm text-muted">
          Uploaded PDFs and their extracted data stay until you delete them. Select documents on the{" "}
          <Link href="/app/documents" className="text-violet hover:underline">Documents</Link> page to export or permanently delete them.
          Exported files you&apos;ve downloaded are not affected.
        </p>
        <div className="flex flex-wrap gap-2">
          <Link href="/app/documents" className="btn">Manage documents</Link>
          <Link href="/app/exports" className="btn">Export history</Link>
        </div>
        <div className="rounded-xl border border-line p-4">
          <div className="font-medium">Delete account</div>
          <p className="mt-1 text-sm text-muted">Closing an account and removing all of its data will be available when accounts launch.</p>
          <button type="button" className="btn mt-3 text-red" disabled>Delete account</button>
        </div>
      </Section>

      <Section icon={CreditCard} title="Subscription" description="Your plan and monthly usage.">
        <div className="flex flex-wrap items-center gap-3 rounded-xl border border-line p-4">
          <div>
            <div className="font-medium">{MOCK_SUBSCRIPTION.planId ? PLANS[MOCK_SUBSCRIPTION.planId].name : "No plan"}</div>
            <div className="text-sm text-muted">Billing is not yet available</div>
          </div>
          <Link href="/app/billing" className="btn ml-auto">Plan and billing</Link>
        </div>
      </Section>
    </div>
  );
}

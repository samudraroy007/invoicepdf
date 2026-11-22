import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { CreditCard, SlidersHorizontal, UserRound } from "lucide-react";
import { PageHeader, PreviewNote } from "@/components/ui";
import { MOCK_PROFILE, MOCK_SUBSCRIPTION } from "@/lib/placeholders";

export const metadata: Metadata = { title: "Settings" };

function Section({ icon: Icon, title, description, children }: { icon: typeof UserRound; title: string; description: string; children: ReactNode }) {
  return (
    <section className="card grid gap-6 p-5 md:grid-cols-[240px_1fr] md:p-6">
      <div>
        <h2 className="flex items-center gap-2 font-semibold"><Icon className="size-4 text-muted" aria-hidden /> {title}</h2>
        <p className="mt-1 text-sm text-muted">{description}</p>
      </div>
      <div className="space-y-4">{children}</div>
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
      <PreviewNote>Accounts and billing are not connected yet. These settings are a preview and are not saved.</PreviewNote>

      <Section icon={UserRound} title="Profile" description="Your name and contact details.">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Full name"><input className="input" name="name" autoComplete="name" defaultValue={MOCK_PROFILE.name} /></Field>
          <Field label="Company"><input className="input" name="company" autoComplete="organization" defaultValue={MOCK_PROFILE.company} /></Field>
        </div>
        <Field label="Email"><input className="input" type="email" name="email" autoComplete="email" defaultValue={MOCK_PROFILE.email} /></Field>
        <div className="flex justify-end"><button className="btn-primary" disabled>Save profile</button></div>
      </Section>

      <Section icon={SlidersHorizontal} title="Preferences" description="Defaults for exports and how values are shown.">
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
        <div className="flex justify-end"><button className="btn-primary" disabled>Save preferences</button></div>
      </Section>

      <Section icon={CreditCard} title="Subscription" description="Your plan and monthly usage.">
        <div className="flex flex-wrap items-center gap-3 rounded-xl border border-line p-4">
          <div>
            <div className="font-medium">{MOCK_SUBSCRIPTION.plan}</div>
            <div className="text-sm text-muted">{MOCK_SUBSCRIPTION.status}</div>
          </div>
          <Link href="/#pricing" className="btn ml-auto">View plans</Link>
        </div>
        <div>
          <div className="mb-1.5 flex justify-between text-sm"><span className="font-medium">Invoices this month</span><span className="text-muted">Usage tracking not connected</span></div>
          <div className="h-2 rounded-full bg-side" aria-hidden />
        </div>
      </Section>
    </div>
  );
}

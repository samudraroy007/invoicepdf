import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { CheckCircle2, Code2, CreditCard, Database, FileSpreadsheet, FolderOpen, KeyRound, Mail, Send, SlidersHorizontal, UserRound, Users } from "lucide-react";
import { logOut } from "@/app/(auth)/actions";
import { SubmitButton } from "@/components/bits";
import { LeaveForm } from "@/components/leave";
import { DeleteAccountForm } from "@/components/DeleteAccountForm";
import { ProfileForm } from "@/components/ProfileForm";
import { MAX_MB } from "@/lib/extract";
import { AccountingApps, ApiKeysManager, ClientsManager, InboundEmail, LeaveTeam, TeamManager, TemplatesManager, WebhooksManager } from "@/components/WorkspaceSettings";
import { availableProviders, listConnections, PROVIDER_NAME } from "@/lib/accounting";
import { listApiKeys } from "@/lib/api-keys";
import { getAddress, inboundDomain } from "@/lib/inbound";
import { integrations } from "@/lib/integrations-db";
import { listWebhooks } from "@/lib/webhooks";
import { pageWorkspace, workspaceDb } from "@/lib/owner";
import { repo } from "@/lib/repo";
import { listMembers } from "@/lib/team";
import { PageHeader, PreviewNote } from "@/components/ui";
import { PLANS } from "@/lib/pricing";
import { MANUAL_PLAN_ID } from "@/lib/billing";
import { billingDate, shownSubscription } from "@/lib/razorpay";
import { authConfigured } from "@/lib/supabase/config";
import { currentUser, supabaseServer } from "@/lib/supabase/server";
import { cookies, headers } from "next/headers";
import { RETENTION_DAYS } from "@/lib/retention";

export const metadata: Metadata = { title: "Settings" };

/** `later`: the section needs accounts, so its controls are rendered disabled and labelled as such. */
function Section({ icon: Icon, title, description, later = false, children }: { icon: typeof UserRound; title: string; description: string; later?: boolean; children: ReactNode }) {
  return (
    <section className="card grid grid-cols-[minmax(0,1fr)] gap-6 p-5 md:grid-cols-[240px_minmax(0,1fr)] md:p-6" aria-labelledby={`s-${title}`}>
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

/** The signed-in user's profile row. RLS returns only their own row; the filter just makes the intent explicit. */
async function account() {
  if (!authConfigured()) return null;
  const user = await currentUser();
  if (!user) return null;
  const sb = await supabaseServer();
  const { data: profile, error } = await sb.from("profiles").select("full_name, email, created_at").eq("user_id", user.id).maybeSingle();
  return { id: user.id, email: user.email ?? "", profile, error: Boolean(error) };
}

export default async function SettingsPage({ searchParams }: PageProps<"/app/settings">) {
  const [me, ws] = await Promise.all([account(), pageWorkspace()]);
  const sub = me ? await shownSubscription(me.id) : null;
  const providers = availableProviders();
  const mailDomain = integrations.client ? inboundDomain() : null;
  const [clients, templates, members, apiKeys, hooks, inbound, connections] = await Promise.all([
    ws.perks.clientFolders ? repo.listClients(ws.ownerId) : [],
    ws.perks.templates ? repo.listTemplates(ws.ownerId) : [],
    ws.perks.users > 1 && !ws.member && me ? listMembers(ws.ownerId).catch(() => null) : [],
    ws.perks.api && !ws.member && me ? listApiKeys(workspaceDb.client(), ws.ownerId).catch(() => null) : [],
    ws.perks.api && !ws.member && integrations.client ? listWebhooks(ws.ownerId).catch(() => null) : [],
    ws.perks.integrations && mailDomain ? getAddress(ws.ownerId).catch(() => null) : null,
    ws.perks.integrations && providers.length && !ws.member ? listConnections(ws.ownerId).catch(() => null) : [],
  ]);
  const host = (await headers()).get("host");
  const origin = host ? `${host.startsWith("localhost") ? "http" : "https"}://${host}` : "";
  const upsell = (what: string) => <p className="text-sm text-muted">{what} <Link href="/app/billing" className="text-accent hover:underline">See plans</Link></p>;
  const end = billingDate(sub?.current_period_end ?? null);
  const accountingResult = (await cookies()).get("accounting_result")?.value ?? null;
  const passwordUpdated = (await searchParams).password === "updated";
  return (
    <div className="space-y-6">
      <PageHeader title="Settings" description="Manage your profile, preferences and plan."
        actions={me && <LeaveForm action={logOut}><SubmitButton label="Log out" busy="Logging out…" className="btn" /></LeaveForm>} />
      {passwordUpdated && <p role="status" className="flex items-center gap-2 rounded-lg bg-green-soft px-3 py-2 text-sm text-green"><CheckCircle2 className="size-4" aria-hidden /> Your password was changed.</p>}
      <PreviewNote>{me ? "Preferences can't be saved yet; they are shown disabled until that's available." : "Accounts are not connected on this server, so profile, preferences and security settings can't be saved. They are shown disabled."}</PreviewNote>

      {me ? (
        <Section icon={UserRound} title="Profile" description={me.profile ? `Account created ${new Date(me.profile.created_at).toLocaleDateString("en-US", { dateStyle: "medium" })}.` : "Your name and email."}>
          {me.profile
            ? <ProfileForm name={me.profile.full_name ?? ""} email={me.email} />
            : <p role="alert" className="rounded-lg bg-red-soft px-3 py-2 text-sm text-red">Your profile couldn&apos;t be loaded{me.error ? "" : " (it doesn't exist yet)"}. Check that the database migrations are applied.</p>}
        </Section>
      ) : (
        <Section icon={UserRound} title="Profile" description="Your name and contact details." later>
          <Field label="Full name"><input className="input" name="name" autoComplete="name" /></Field>
          <Field label="Email"><input className="input" type="email" name="email" autoComplete="email" /></Field>
          <div className="flex justify-end"><button type="button" className="btn-primary">Save profile</button></div>
        </Section>
      )}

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
          <input type="checkbox" className="mt-0.5 accent-accent" name="notify" />
          <span><span className="font-medium">Email me when a batch finishes</span><span className="block text-muted">Sent once all documents in an upload are processed.</span></span>
        </label>
        <div className="flex justify-end"><button type="button" className="btn-primary">Save preferences</button></div>
      </Section>

      {me ? (
        <Section icon={KeyRound} title="Security" description="Sign-in.">
          <p className="text-sm text-muted">You sign in with Google as {me.email}. Passwords and two-step verification are managed in your Google account.</p>
        </Section>
      ) : (
      <Section icon={KeyRound} title="Security" description="Password and sign-in." later>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Current password"><input className="input" type="password" name="current" autoComplete="current-password" /></Field>
          <Field label="New password"><input className="input" type="password" name="new" autoComplete="new-password" /></Field>
        </div>
        <div className="flex justify-end"><button type="button" className="btn-primary">Change password</button></div>
      </Section>
      )}

      <Section icon={Users} title="Team" description="Every paid plan: unlimited people share one workspace.">
        {ws.member ? <><p className="text-sm text-muted">You&apos;re a member of a team. Your team owner manages members and billing.</p><LeaveTeam /></>
          : !me ? <p className="text-sm text-muted">Teams need accounts, which aren&apos;t connected on this server.</p>
          : ws.perks.users > 1 ? (members ? <TeamManager members={members} seats={ws.perks.users} /> : <p role="alert" className="text-sm text-red">The team couldn&apos;t be loaded. Reload to try again.</p>)
          : upsell("Add as many colleagues as you like with any paid plan.")}
      </Section>

      <Section icon={Code2} title="API and webhooks" description="Connect your own software, Zapier or Make. API and Business plans.">
        {ws.member ? <p className="text-sm text-muted">Your team owner manages API keys.</p>
          : !me ? <p className="text-sm text-muted">API keys need accounts, which aren&apos;t connected on this server.</p>
          : ws.perks.api ? (apiKeys && hooks ? <><ApiKeysManager keys={apiKeys} origin={origin} maxMb={MAX_MB} /><WebhooksManager hooks={hooks} /></> : <p role="alert" className="text-sm text-red">API keys couldn&apos;t be loaded. Reload to try again.</p>)
          : upsell("Upload and read invoices from your own software with the API or Business plan.")}
      </Section>

      {/* Shown only once the server has the service's keys (.env.example). */}
      {mailDomain && (
        <Section icon={Mail} title="Email invoices in" description="Forward bills instead of uploading them, up to 4 MB per email. Pro and Business.">
          {ws.perks.integrations
            ? <InboundEmail address={inbound && `${inbound.token}@${mailDomain}`} last={inbound?.last_at ? { at: inbound.last_at, result: inbound.last_result ?? "" } : null} owner={!ws.member} />
            : upsell("Get a private address for your invoices with the Pro or Business plan.")}
        </Section>
      )}

      {providers.length > 0 && (
        <div id="accounting">
          <Section icon={Send} title="Accounting apps" description="Send reviewed invoices straight into your books. Pro and Business.">
            {ws.member ? <p className="text-sm text-muted">Your team owner manages these connections.</p>
              : !ws.perks.integrations ? upsell("Send bills straight to your accounting software with the Pro or Business plan.")
              : connections ? <AccountingApps result={accountingResult} apps={providers.map((id) => ({ id, name: PROVIDER_NAME[id], company: connections.find((c) => c.provider === id)?.tenant_name ?? null }))} />
              : <p role="alert" className="text-sm text-red">Your connections couldn&apos;t be loaded. Reload to try again.</p>}
          </Section>
        </div>
      )}

      <Section icon={FolderOpen} title="Client folders" description="Sort invoices by client. Pro and Business.">
        {ws.perks.clientFolders ? <ClientsManager clients={clients} /> : upsell("Keep each client's invoices in their own folder with the Pro or Business plan.")}
      </Section>

      <Section icon={FileSpreadsheet} title="Export templates" description="Your own columns and column names, saved for every export. Pro and Business.">
        {ws.perks.templates ? <TemplatesManager templates={templates} /> : upsell("Save your column order and names once with the Pro or Business plan.")}
      </Section>

      <Section icon={Database} title="Your data" description="Documents and exports stored by this workspace.">
        <p className="text-sm text-muted">
          For your privacy, each uploaded PDF and its extracted data are permanently deleted {ws.perks.retentionDays} days after upload on your plan.
          {ws.perks.retentionDays > RETENTION_DAYS && "You can choose to keep them longer. "}Select documents on the{" "}
          <Link href="/app/documents" className="text-accent underline">Documents</Link> page to export or permanently delete them.
          Exported files you&apos;ve downloaded are not affected.
        </p>
        <div className="flex flex-wrap gap-2">
          <Link href="/app/documents" className="btn">Manage documents</Link>
          <Link href="/app/exports" className="btn">Export history</Link>
          <a href="/api/account/export" download className="btn">Download my data</a>
        </div>
        {me ? <DeleteAccountForm email={me.email} /> : (
          <div className="rounded-xl border border-line p-4">
            <div className="font-medium">Delete account</div>
            <p className="mt-1 text-sm text-muted">Accounts aren&apos;t connected on this server, so there is no account to delete. Delete documents on the Documents page.</p>
          </div>
        )}
      </Section>

      <Section icon={CreditCard} title="Subscription" description="Your plan and monthly usage.">
        <div className="flex flex-wrap items-center gap-3 rounded-xl border border-line p-4">
          <div>
            <div className="font-medium">{sub ? PLANS[sub.plan].name : "Free"}</div>
            <div className="text-sm text-muted">{!sub ? "No paid plan" : sub.provider_plan_id === MANUAL_PLAN_ID ? `Ends on ${end}` : sub.cancel_at_period_end ? `Cancels on ${end ?? "the end of the period"}` : end ? `Renews on ${end}` : "Activating"}</div>
          </div>
          <Link href="/app/billing" className="btn ml-auto">Plan and billing</Link>
        </div>
      </Section>
    </div>
  );
}

"use client";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { ArrowDown, ArrowUp, LoaderCircle, Plus, Trash2, X } from "lucide-react";
import { TEMPLATE_FIELDS } from "@/lib/export-formats";
import type { Client, ExportTemplate, TemplateColumn } from "@/lib/schema";
import { ConfirmDialog } from "./ConfirmDialog";

/** Sends JSON to one of the workspace routes; the server's error text, or null when it worked. */
async function send(url: string, method: "POST" | "PATCH" | "DELETE", body: unknown): Promise<string | null> {
  try {
    const res = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return res.ok ? null : ((await res.json().catch(() => null))?.error ?? "That didn't work. Try again.");
  } catch {
    return "Couldn't reach the server. Check your connection and try again.";
  }
}

/** Runs a request, shows its error and refreshes the page data. */
function useAction() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (fn: () => Promise<string | null>) => {
    setBusy(true);
    const e = await fn();
    setError(e);
    setBusy(false);
    router.refresh();
    return !e;
  };
  return { busy, error, run };
}

const Err = ({ error }: { error: string | null }) => (error ? <p role="alert" className="rounded-lg bg-red-soft px-3 py-2 text-sm text-red">{error}</p> : null);

export function ClientsManager({ clients }: { clients: Client[] }) {
  const { busy, error, run } = useAction();
  const [name, setName] = useState("");
  async function add(e: FormEvent) {
    e.preventDefault();
    if (await run(() => send("/api/clients", "POST", { name }))) setName("");
  }
  return (
    <div className="space-y-3">
      <form onSubmit={add} className="flex gap-2">
        <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Client name, e.g. Sharma Traders" aria-label="New client name" maxLength={120} required />
        <button className="btn-primary shrink-0" disabled={busy}><Plus className="size-4" aria-hidden /> Add client</button>
      </form>
      <Err error={error} />
      {clients.length ? (
        <ul className="divide-y divide-line rounded-xl border border-line">
          {clients.map((c) => (
            <li key={c.id} className="flex items-center gap-2 px-3 py-2 text-sm">
              <span className="min-w-0 flex-1 truncate">{c.name}</span>
              <button type="button" className="grid size-8 place-items-center rounded-lg text-muted hover:bg-side hover:text-red" disabled={busy} aria-label={`Delete client ${c.name}`} title="Delete folder (its documents stay, unfiled)"
                onClick={() => run(() => send("/api/clients", "DELETE", { id: c.id }))}><Trash2 className="size-4" aria-hidden /></button>
            </li>
          ))}
        </ul>
      ) : <p className="text-sm text-muted">No clients yet. Add one, then file documents under it from the Documents page or when you upload.</p>}
    </div>
  );
}

const FIELD_KEYS = Object.keys(TEMPLATE_FIELDS);

function TemplateEditor({ initial, onDone }: { initial?: ExportTemplate; onDone: () => void }) {
  const { busy, error, run } = useAction();
  const [name, setName] = useState(initial?.name ?? "");
  const [cols, setCols] = useState<TemplateColumn[]>(initial?.columns ?? [
    { field: "invoiceDate", header: "Date" }, { field: "supplier", header: "Supplier" }, { field: "invoiceNumber", header: "Invoice No" }, { field: "total", header: "Amount" },
  ]);
  const [pick, setPick] = useState(FIELD_KEYS.find((k) => !cols.some((c) => c.field === k)) ?? FIELD_KEYS[0]);
  const move = (i: number, d: -1 | 1) => setCols((c) => { const n = [...c]; [n[i], n[i + d]] = [n[i + d], n[i]]; return n; });
  async function save(e: FormEvent) {
    e.preventDefault();
    if (await run(() => send("/api/templates", "POST", { id: initial?.id, name, columns: cols }))) onDone();
  }
  return (
    <form onSubmit={save} className="space-y-3 rounded-xl border border-line p-4">
      <label className="block text-sm"><span className="mb-1.5 block font-medium">Template name</span>
        <input className="input" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} required placeholder="e.g. My Tally columns" /></label>
      <p className="text-xs text-muted">Columns, in file order. Rename each column the way your software expects it. Adding a line field gives one row per line item.</p>
      <ol className="space-y-1.5">
        {cols.map((c, i) => (
          <li key={i} className="flex items-center gap-2 text-sm">
            <span className="w-40 shrink-0 truncate text-muted" title={TEMPLATE_FIELDS[c.field]?.label}>{TEMPLATE_FIELDS[c.field]?.label}</span>
            <input className="input" value={c.header} aria-label={`Column name for ${TEMPLATE_FIELDS[c.field]?.label}`} maxLength={80} required
              onChange={(e) => setCols((all) => all.map((x, j) => (j === i ? { ...x, header: e.target.value } : x)))} />
            <button type="button" className="grid size-8 shrink-0 place-items-center rounded-lg text-muted hover:bg-side disabled:opacity-30" disabled={i === 0} onClick={() => move(i, -1)} aria-label="Move up"><ArrowUp className="size-4" aria-hidden /></button>
            <button type="button" className="grid size-8 shrink-0 place-items-center rounded-lg text-muted hover:bg-side disabled:opacity-30" disabled={i === cols.length - 1} onClick={() => move(i, 1)} aria-label="Move down"><ArrowDown className="size-4" aria-hidden /></button>
            <button type="button" className="grid size-8 shrink-0 place-items-center rounded-lg text-muted hover:bg-side hover:text-red" onClick={() => setCols((all) => all.filter((_, j) => j !== i))} aria-label="Remove column"><X className="size-4" aria-hidden /></button>
          </li>
        ))}
      </ol>
      <div className="flex gap-2">
        <select className="input w-auto" value={pick} onChange={(e) => setPick(e.target.value)} aria-label="Field to add">
          {FIELD_KEYS.map((k) => <option key={k} value={k}>{TEMPLATE_FIELDS[k].label}</option>)}
        </select>
        <button type="button" className="btn" disabled={cols.length >= 60} onClick={() => setCols((c) => [...c, { field: pick, header: TEMPLATE_FIELDS[pick].label }])}><Plus className="size-4" aria-hidden /> Add column</button>
      </div>
      <Err error={error} />
      <div className="flex justify-end gap-2">
        <button type="button" className="btn" onClick={onDone}>Cancel</button>
        <button className="btn-primary" disabled={busy || !cols.length}>{busy && <LoaderCircle className="size-4 animate-spin" aria-hidden />} Save template</button>
      </div>
    </form>
  );
}

export function TemplatesManager({ templates }: { templates: ExportTemplate[] }) {
  const { busy, error, run } = useAction();
  const [editing, setEditing] = useState<ExportTemplate | "new" | null>(null);
  if (editing) return <TemplateEditor key={editing === "new" ? "new" : editing.id} initial={editing === "new" ? undefined : editing} onDone={() => setEditing(null)} />;
  return (
    <div className="space-y-3">
      {templates.length > 0 && (
        <ul className="divide-y divide-line rounded-xl border border-line">
          {templates.map((t) => (
            <li key={t.id} className="flex items-center gap-2 px-3 py-2 text-sm">
              <span className="min-w-0 flex-1 truncate"><span className="font-medium">{t.name}</span> <span className="text-muted">· {t.columns.length} column{t.columns.length === 1 ? "" : "s"}</span></span>
              <button type="button" className="btn" onClick={() => setEditing(t)}>Edit</button>
              <button type="button" className="grid size-8 place-items-center rounded-lg text-muted hover:bg-side hover:text-red" disabled={busy} aria-label={`Delete template ${t.name}`}
                onClick={() => run(() => send("/api/templates", "DELETE", { id: t.id }))}><Trash2 className="size-4" aria-hidden /></button>
            </li>
          ))}
        </ul>
      )}
      <Err error={error} />
      <button type="button" className="btn" onClick={() => setEditing("new")}><Plus className="size-4" aria-hidden /> New template</button>
    </div>
  );
}

export function TeamManager({ members, seats }: { members: string[]; seats: number }) {
  const { busy, error, run } = useAction();
  const [email, setEmail] = useState("");
  const full = members.length >= seats - 1;
  async function add(e: FormEvent) {
    e.preventDefault();
    if (await run(() => send("/api/team", "POST", { email }))) setEmail("");
  }
  return (
    <div className="space-y-3">
      <p className="text-sm text-muted">{seats === Infinity ? `${members.length + 1} users, no limit.` : `${members.length + 1} of ${seats} users.`} Members work in your documents, clients and templates and use your monthly pages. They sign up or log in with the email you add here and accept your invitation; billing stays with you.</p>
      <form onSubmit={add} className="flex gap-2">
        <input className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="colleague@yourfirm.com" aria-label="Team member email" required disabled={full} />
        <button className="btn-primary shrink-0" disabled={busy || full}><Plus className="size-4" aria-hidden /> Add member</button>
      </form>
      <Err error={error} />
      {members.length > 0 && (
        <ul className="divide-y divide-line rounded-xl border border-line">
          {members.map((m) => (
            <li key={m} className="flex items-center gap-2 px-3 py-2 text-sm">
              <span className="min-w-0 flex-1 truncate">{m}</span>
              <button type="button" className="grid size-8 place-items-center rounded-lg text-muted hover:bg-side hover:text-red" disabled={busy} aria-label={`Remove ${m}`}
                onClick={() => run(() => send("/api/team", "DELETE", { email: m }))}><Trash2 className="size-4" aria-hidden /></button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Shown to someone who was invited: nothing is shared until they accept. */
export function TeamInvite({ invite }: { invite: { ownerId: string; from: string } }) {
  const { busy, error, run } = useAction();
  return (
    <section className="card space-y-3 p-4" aria-label="Team invitation">
      <p className="text-sm"><strong>{invite.from}</strong> invited you to their team. If you join, you work in their workspace: they can see and delete everything you upload from then on. Accept only if you know this person.</p>
      <div className="flex gap-2">
        <button type="button" className="btn-primary" disabled={busy} onClick={() => run(() => send("/api/team", "PATCH", { accept: invite.ownerId }))}>Join team</button>
        <button type="button" className="btn" disabled={busy} onClick={() => run(() => send("/api/team", "PATCH", { leave: true }))}>Decline</button>
      </div>
      <Err error={error} />
    </section>
  );
}

export function LeaveTeam() {
  const { busy, error, run } = useAction();
  return (
    <>
      <button type="button" className="btn" disabled={busy} onClick={() => confirm("Leave this team? You go back to your own workspace. What you uploaded stays with the team.") && run(() => send("/api/team", "PATCH", { leave: true }))}>Leave team</button>
      <Err error={error} />
    </>
  );
}

type Key = { id: string; name: string; prefix: string; created_at: string; last_used_at: string | null };

/** API keys: make one (shown once), see when each was last used, revoke. */
export function ApiKeysManager({ keys, origin, maxMb }: { keys: Key[]; origin: string; maxMb: number }) {
  const { busy, error, run } = useAction();
  const [name, setName] = useState("");
  const [fresh, setFresh] = useState<string | null>(null);
  async function add(e: FormEvent) {
    e.preventDefault();
    await run(async () => {
      try {
        const res = await fetch("/api/api-keys", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name }) });
        const body = await res.json().catch(() => null);
        if (!res.ok) return body?.error ?? "That didn't work. Try again.";
        setFresh(body.key);
        setName("");
        return null;
      } catch {
        return "Couldn't reach the server. Check your connection and try again.";
      }
    });
  }
  return (
    <div className="space-y-3">
      <form onSubmit={add} className="flex gap-2">
        <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Key name, e.g. Production" aria-label="API key name" maxLength={80} required />
        <button className="btn-primary shrink-0" disabled={busy}><Plus className="size-4" aria-hidden /> New key</button>
      </form>
      <Err error={error} />
      {fresh && (
        <div role="status" className="space-y-1 rounded-lg bg-green-soft px-3 py-2 text-sm">
          <p className="font-medium">Copy this key now. It won&apos;t be shown again.</p>
          <code className="block break-all select-all">{fresh}</code>
        </div>
      )}
      {keys.length > 0 && (
        <ul className="divide-y divide-line rounded-xl border border-line">
          {keys.map((k) => (
            <li key={k.id} className="flex items-center gap-2 px-3 py-2 text-sm">
              <span className="min-w-0 flex-1 truncate">{k.name} <span className="text-muted">{k.prefix}… · {k.last_used_at ? `last used ${k.last_used_at.slice(0, 10)}` : "never used"}</span></span>
              <button type="button" className="grid size-8 place-items-center rounded-lg text-muted hover:bg-side hover:text-red" disabled={busy} aria-label={`Revoke ${k.name}`}
                onClick={() => run(() => send("/api/api-keys", "DELETE", { id: k.id }))}><Trash2 className="size-4" aria-hidden /></button>
            </li>
          ))}
        </ul>
      )}
      <pre className="overflow-x-auto rounded-lg bg-side p-3 text-xs">{`# Upload PDFs, JPGs or PNGs: at most 4 MB in one request
curl -H "Authorization: Bearer ipk_…" -F files=@invoice.pdf ${origin}/api/documents

# Upload a bigger PDF (up to ${maxMb} MB) in three steps
# 1. Ask for an upload link. size is in bytes; sha256 is the file's SHA-256 checksum in lower case
curl -H "Authorization: Bearer ipk_…" -H "Content-Type: application/json" -d '{"fileName":"invoice.pdf","type":"application/pdf","size":9000000,"sha256":"…"}' ${origin}/api/uploads
# 2. Send the file to the uploadUrl you got back (within 30 minutes, no key needed)
curl -X PUT -H "Content-Type: application/pdf" --data-binary @invoice.pdf "<uploadUrl>"
# 3. Finish, with the intentId from step 1. If the answer says "retry": true, do this step again
curl -X POST -H "Authorization: Bearer ipk_…" ${origin}/api/uploads/<intentId>/finalize

# List documents and their extracted data
curl -H "Authorization: Bearer ipk_…" ${origin}/api/documents
# One document
curl -H "Authorization: Bearer ipk_…" ${origin}/api/documents/<id>`}</pre>
    </div>
  );
}

type Hook = { id: string; url: string; last_status: string | null; last_at: string | null };

/** Outgoing webhooks: add one (its signing secret is shown once), send a test, delete. */
export function WebhooksManager({ hooks }: { hooks: Hook[] }) {
  const { busy, error, run } = useAction();
  const [url, setUrl] = useState("");
  const [note, setNote] = useState<{ title: string; code?: string } | null>(null);
  const post = (body: object, onOk: (reply: { secret?: string; ok?: boolean; status?: string }) => string | null) => run(async () => {
    try {
      const res = await fetch("/api/hooks", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const reply = await res.json().catch(() => null);
      return res.ok ? onOk(reply) : (reply?.error ?? "That didn't work. Try again.");
    } catch {
      return "Couldn't reach the server. Check your connection and try again.";
    }
  });
  function add(e: FormEvent) {
    e.preventDefault();
    setNote(null);
    post({ url }, (r) => (setNote({ title: "Signing secret, shown only now. Zapier and Make don't need it.", code: r.secret }), setUrl(""), null));
  }
  const test = (id: string) => (setNote(null), post({ test: id }, (r) => (r.ok ? (setNote({ title: "Test sent. It carries your newest invoice." }), null) : `The test failed (${r.status}). Check the address.`)));
  return (
    <div className="space-y-3">
      <h3 className="text-sm font-semibold">Webhooks</h3>
      <p className="text-sm text-muted">We send each invoice to this address when it is extracted and again when you mark it reviewed. In Zapier, add the trigger &ldquo;Webhooks by Zapier: Catch Hook&rdquo; and paste its address here.</p>
      <form onSubmit={add} className="flex gap-2">
        <input className="input" type="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://hooks.zapier.com/…" aria-label="Webhook address" maxLength={2000} required />
        <button className="btn-primary shrink-0" disabled={busy}><Plus className="size-4" aria-hidden /> Add webhook</button>
      </form>
      <Err error={error} />
      {note && (
        <div role="status" className="space-y-1 rounded-lg bg-green-soft px-3 py-2 text-sm">
          <p className="font-medium">{note.title}</p>
          {note.code && <code className="block break-all select-all">{note.code}</code>}
        </div>
      )}
      {hooks.length > 0 && (
        <ul className="divide-y divide-line rounded-xl border border-line">
          {hooks.map((h) => (
            <li key={h.id} className="flex items-center gap-2 px-3 py-2 text-sm">
              <span className="min-w-0 flex-1"><span className="block truncate">{h.url}</span><span className="text-xs text-muted">{h.last_status ? `last result: ${h.last_status}, ${h.last_at?.slice(0, 10)}` : "nothing sent yet"}</span></span>
              <button type="button" className="btn" disabled={busy} onClick={() => test(h.id)}>Send test</button>
              <button type="button" className="grid size-8 place-items-center rounded-lg text-muted hover:bg-side hover:text-red" disabled={busy} aria-label={`Delete webhook ${h.url}`}
                onClick={() => run(() => send("/api/hooks", "DELETE", { id: h.id }))}><Trash2 className="size-4" aria-hidden /></button>
            </li>
          ))}
        </ul>
      )}
      <p className="text-xs text-muted">Own software: check the <code>X-InvoicePulls-Signature</code> header, &ldquo;sha256=&rdquo; plus the HMAC-SHA256 of the raw body with the signing secret.</p>
    </div>
  );
}

/** The workspace's private address for emailing invoices in. */
export function InboundEmail({ address, last, owner }: { address: string | null; last: { at: string; result: string } | null; owner: boolean }) {
  const { busy, error, run } = useAction();
  const [asking, setAsking] = useState(false);
  const renew = () => run(() => send("/api/inbound", "POST", {})).then(() => setAsking(false));
  return (
    <div className="space-y-3">
      {address ? (
        <>
          <p className="text-sm text-muted">Forward invoices to this address, or give it to suppliers. Attached PDF, JPG and PNG files are added to your documents and use your monthly pages. <strong className="font-medium text-ink">All attachments in one email together must be under 4 MB.</strong> A bigger email is not added: upload those files on the Upload page instead.</p>
          <code className="block rounded-lg bg-side px-3 py-2 text-sm break-all select-all">{address}</code>
          <p className="text-xs text-muted">{last ? `Last email ${last.at.slice(0, 10)}: ${last.result}` : "No email received yet."}</p>
        </>
      ) : <p className="text-sm text-muted">{owner ? "Get a private address, then forward invoices to it instead of uploading them." : "Ask your team owner to turn this on."}</p>}
      <Err error={error} />
      {owner && <button type="button" className={address ? "btn" : "btn-primary"} disabled={busy} onClick={() => (address ? setAsking(true) : renew())}>{address ? "Get a new address" : "Create my address"}</button>}
      <ConfirmDialog open={asking} title="Replace this address?" confirmLabel="Get a new address" busy={busy} onConfirm={renew} onCancel={() => setAsking(false)}>
        Email sent to the old address will be ignored from now on. Do this if it gets spam.
      </ConfirmDialog>
    </div>
  );
}

/** Connect or disconnect Xero and QuickBooks. Connecting leaves this page for the provider's own sign-in. */
export function AccountingApps({ apps, result }: { apps: { id: string; name: string; company: string | null }[]; result: string | null }) {
  const { busy, error, run } = useAction();
  return (
    <div className="space-y-3">
      {result && <p role="status" className={`rounded-lg px-3 py-2 text-sm ${result === "connected" ? "bg-green-soft text-green" : "bg-red-soft text-red"}`}>{result === "connected" ? "Connected. Select reviewed invoices on the Documents page and choose Send." : result}</p>}
      <Err error={error} />
      <ul className="divide-y divide-line rounded-xl border border-line">
        {apps.map((a) => (
          <li key={a.id} className="flex items-center gap-2 px-3 py-2 text-sm">
            <span className="min-w-0 flex-1 truncate"><span className="font-medium">{a.name}</span> <span className="text-muted">{a.company ? `· ${a.company}` : "· not connected"}</span></span>
            {/* A full page load on purpose: it redirects to the provider. */}
            <a className="btn" href={`/api/accounting/${a.id}/connect`}>{a.company ? "Change" : "Connect"}</a>
            {a.company && <button type="button" className="btn" disabled={busy} onClick={() => run(() => send(`/api/accounting/${a.id}`, "DELETE", {}))}>Disconnect</button>}
          </li>
        ))}
      </ul>
    </div>
  );
}

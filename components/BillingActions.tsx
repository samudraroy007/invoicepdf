"use client";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { BRAND } from "@/lib/brand";
import { PLANS, TOPUP_PAGES, type PlanId } from "@/lib/pricing";

type RazorpayCtor = new (o: Record<string, unknown>) => { open(): void };
declare global { interface Window { Razorpay?: RazorpayCtor } }

let script: Promise<void> | null = null;
const loadCheckout = () => (script ??= new Promise<void>((resolve, reject) => {
  const s = document.createElement("script");
  s.src = "https://checkout.razorpay.com/v1/checkout.js";
  s.onload = () => resolve();
  s.onerror = () => { script = null; reject(new Error("Checkout couldn't load")); };
  document.body.appendChild(s);
}));

/** Whether the "add bank statements" box on the billing page is ticked. */
const bankChosen = () => (document.querySelector('input[name="bank-addon"]') as HTMLInputElement | null)?.checked === true;

/** The period picked in PlanCards' Monthly | Yearly toggle. */
const chosenInterval = () => ((document.querySelector('input[name="billing-period"]:checked') as HTMLInputElement | null)?.value === "yearly" ? "year" : "month");

async function post(url: string, body?: unknown) {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error ?? "Something went wrong. Try again.");
  return json;
}

/**
 * Subscribe (no plan yet, or `replaces`: an upgrade that must be bought anew) or change plan. Payment success grants nothing here: the webhook activates the plan.
 * `interval` and `bank` are given by the add-on button; otherwise they are what the page's toggle and box say.
 */
export function PlanButton({ plan, label, primary, change, replaces, interval, bank: withBank }: { plan: PlanId; label: string; primary: boolean; change: boolean; replaces?: string; interval?: "month" | "year"; bank?: boolean }) {
  const router = useRouter();
  const [state, setState] = useState<"idle" | "busy" | "activating" | "done">("idle");
  const [msg, setMsg] = useState<string | null>(null);
  // Loaded before the click, so the payment window opens sooner. A failure is retried, and shown, on click.
  useEffect(() => { if (!change) loadCheckout().catch(() => {}); }, [change]);

  async function click() {
    if (replaces && !confirm(`You pay for the new plan in full now. It replaces your ${replaces} plan as soon as you've paid, and the unused part of that plan is refunded to how you paid for it.`)) return;
    setMsg(null);
    setState("busy");
    try {
      if (change) {
        if (!confirm(`Switch to ${PLANS[plan].name} (${chosenInterval() === "year" ? "yearly" : "monthly"})? An upgrade starts now and charges the difference; a downgrade, or only a new billing period, starts at your next renewal.`)) return setState("idle");
        const r = await post("/api/billing/change", { plan, interval: chosenInterval() });
        setMsg(r.scheduled ? "Done. Your new plan starts at your next renewal." : "Done. Your new plan will show here in a moment.");
        setState("done");
        setTimeout(() => router.refresh(), 3000);
        return;
      }
      const bank = withBank ?? bankChosen();
      const { subscriptionId, keyId } = await post("/api/billing/subscribe", { plan, interval: interval ?? chosenInterval(), bank });
      await loadCheckout();
      new window.Razorpay!({
        key: keyId,
        subscription_id: subscriptionId,
        name: BRAND.name,
        description: `${PLANS[plan].name} plan${bank ? " + bank statements" : ""}`,
        handler: () => {
          setState("activating");
          // The webhook usually lands within seconds; re-render the server page until it shows the plan.
          let n = 0;
          const t = setInterval(() => { router.refresh(); if (++n >= 10) clearInterval(t); }, 3000);
        },
        modal: { ondismiss: () => setState("idle") },
      }).open();
    } catch (e) {
      setMsg((e as Error).message);
      setState("idle");
    }
  }

  return (
    <>
      <button type="button" onClick={click} disabled={state !== "idle"} className={`w-full justify-center ${primary ? "btn-primary" : "btn"}`}>
        {state === "busy" ? "Please wait…" : state === "activating" ? "Activating…" : label}
      </button>
      {state === "activating" && <p className="mt-2 text-center text-xs text-muted" role="status">Payment received. Activating your plan, this takes a few seconds.</p>}
      {msg && <p className="mt-2 text-center text-xs text-muted" role="status">{msg}</p>}
    </>
  );
}

/** Buys one-time page packs (Razorpay Order). The order.paid webhook adds the pages; this only waits for it. */
export function TopUpButton({ price }: { price: string }) {
  const router = useRouter();
  const [packs, setPacks] = useState(1);
  const [state, setState] = useState<"idle" | "busy" | "activating">("idle");
  const [msg, setMsg] = useState<string | null>(null);
  async function click() {
    setMsg(null);
    setState("busy");
    try {
      const { orderId, keyId } = await post("/api/billing/topup", { packs });
      await loadCheckout();
      new window.Razorpay!({
        key: keyId, order_id: orderId, name: BRAND.name, description: `${packs * TOPUP_PAGES} extra pages this month`,
        handler: () => {
          setState("activating");
          let n = 0;
          const t = setInterval(() => { router.refresh(); if (++n >= 10) { clearInterval(t); setState("idle"); } }, 3000);
        },
        modal: { ondismiss: () => setState("idle") },
      }).open();
    } catch (e) {
      setMsg((e as Error).message);
      setState("idle");
    }
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      <select className="input w-auto" value={packs} onChange={(e) => setPacks(Number(e.target.value))} aria-label="Pages to buy">
        {Array.from({ length: 10 }, (_, i) => i + 1).map((n) => <option key={n} value={n}>{n * TOPUP_PAGES} pages</option>)}
      </select>
      <button type="button" className="btn" onClick={click} disabled={state !== "idle"}>{state === "busy" ? "Please wait…" : state === "activating" ? "Adding pages…" : `Buy for ${price} each 100`}</button>
      {msg && <p className="w-full text-xs text-red" role="alert">{msg}</p>}
    </div>
  );
}

/** Adds the bank statements add-on to the current plan (charged now) or removes it (from the next renewal). */
export function BankAddOnButton({ plan, interval, on, price }: { plan: PlanId; interval: "month" | "year"; on: boolean; price: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  async function click() {
    if (!confirm(on ? "Remove bank statements? It stays on until your next renewal." : `Add bank statements for ${price}/month? It starts now and Razorpay charges the difference.`)) return;
    setBusy(true);
    try {
      const r = await post("/api/billing/change", { plan, interval, bank: !on });
      setMsg(r.scheduled ? "Done. The add-on ends at your next renewal." : "Done. It will show here in a moment.");
      setTimeout(() => router.refresh(), 3000);
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <button type="button" className={on ? "btn" : "btn-primary"} onClick={click} disabled={busy}>{busy ? "Please wait…" : on ? "Remove add-on" : `Add for ${price}/month`}</button>
      {msg && <p className="mt-2 text-xs text-muted" role="status">{msg}</p>}
    </>
  );
}

/** One-click cancel at the end of the paid period. */
export function CancelButton({ until }: { until: string | null }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  async function click() {
    if (!confirm(until ? `Cancel your plan? You keep it until ${until}, and you won't be charged again.` : "Cancel your plan? You won't be charged again.")) return;
    setBusy(true);
    try {
      await post("/api/billing/cancel");
      router.refresh();
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <button type="button" className="btn" onClick={click} disabled={busy}>{busy ? "Cancelling…" : "Cancel plan"}</button>
      {msg && <p className="mt-2 text-xs text-red" role="alert">{msg}</p>}
    </>
  );
}

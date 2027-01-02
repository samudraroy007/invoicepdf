"use client";
import { LoaderCircle } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { createPortal, preconnect } from "react-dom";
import { BRAND } from "@/lib/brand";
import { formatPrice, PLANS, TOPUP_PAGES, type Currency, type PlanId } from "@/lib/pricing";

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

/** Covers the page from the click until Razorpay's own window is up, which can take a few seconds. */
const Opening = () => createPortal(
  <div role="status" className="fixed inset-0 z-50 flex items-center justify-center gap-3 bg-black/70 text-base font-medium text-white">
    <LoaderCircle className="size-5 animate-spin" aria-hidden /> Opening secure payment…
  </div>, document.body);

/** The period picked in PlanCards' Monthly | Yearly toggle. */
const chosenInterval = () => ((document.querySelector('input[name="billing-period"]:checked') as HTMLInputElement | null)?.value === "yearly" ? "year" : "month");

async function post(url: string, body?: unknown) {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error ?? "Something went wrong. Try again.");
  return json;
}

/**
 * Subscribe (no plan yet, or an upgrade that is bought by paying the difference) or book a switch for the next renewal. Payment success grants nothing here: the webhook activates the plan.
 * `interval` and `bank` are given for an upgrade; otherwise they are what the page's toggle and box say. With `bank`
 * the button adds the bank statements add-on, outside the plan cards. `shown` is the price on the page (an upgrade's
 * amount, or the plan's price key): the server refuses to charge any other.
 */
export function PlanButton({ plan, label, primary, change, interval, bank: withBank, shown }: { plan: PlanId; label: string; primary: boolean; change: boolean; interval?: "month" | "year"; bank?: boolean; shown: number | string }) {
  const router = useRouter();
  const [state, setState] = useState<"idle" | "busy" | "open" | "activating" | "late" | "done">("idle");
  const [msg, setMsg] = useState<string | null>(null);
  // Loaded before the click, so the payment window opens sooner. A failure is retried, and shown, on click.
  useEffect(() => {
    if (change) return;
    preconnect("https://api.razorpay.com");
    loadCheckout().catch(() => {});
  }, [change]);

  async function click() {
    setMsg(null);
    setState("busy");
    try {
      if (change) {
        if (!confirm(`Switch to ${PLANS[plan].name} (${chosenInterval() === "year" ? "yearly" : "monthly"})? It starts at your next renewal, and you keep your current plan until then.`)) return setState("idle");
        await post("/api/billing/change", { plan, interval: chosenInterval() });
        setMsg("Done. Your new plan starts at your next renewal.");
        setState("done");
        setTimeout(() => router.refresh(), 3000);
        return;
      }
      const bank = withBank ?? bankChosen();
      const { subscriptionId, keyId } = await post("/api/billing/subscribe", { plan, interval: interval ?? chosenInterval(), bank, shown });
      await loadCheckout();
      new window.Razorpay!({
        key: keyId,
        subscription_id: subscriptionId,
        name: BRAND.name,
        description: typeof shown === "number" ? (withBank ? "Add bank statements: difference until your renewal" : `Upgrade to ${PLANS[plan].name}: difference until your renewal`) : `${PLANS[plan].name} plan${bank ? " + bank statements" : ""}`,
        handler: () => {
          setState("activating");
          // The webhook usually lands within seconds; re-render the server page until it shows the plan.
          let n = 0;
          const t = setInterval(() => { router.refresh(); if (++n >= 10) { clearInterval(t); setState("late"); } }, 3000);
        },
        modal: { ondismiss: () => setState("idle") },
      }).open();
      setState("open");
    } catch (e) {
      setMsg((e as Error).message);
      setState("idle");
      router.refresh(); // shows today's price if that is what changed
    }
  }

  return (
    <>
      <button type="button" onClick={click} disabled={state !== "idle"} className={`${withBank ? "" : "w-full justify-center "}${primary ? "btn-primary" : "btn"}`}>
        {state === "busy" || state === "open" ? "Please wait…" : state === "activating" || state === "late" ? "Activating…" : label}
      </button>
      {state === "busy" && !change && <Opening />}
      {state === "activating" && <p className="mt-2 text-center text-xs text-muted" role="status">Payment received. Activating your plan, this takes a few seconds.</p>}
      {state === "late" && <p className="mt-2 text-center text-xs text-muted" role="status">Payment received. Activating is taking longer than usual: your plan will be on within 10 minutes. Don&apos;t pay again; refresh this page to check.</p>}
      {msg && <p className="mt-2 text-center text-xs text-muted" role="status">{msg}</p>}
    </>
  );
}

/** Buys one-time page packs (Razorpay Order). The order.paid webhook adds the pages; this only waits for it. */
export function TopUpButton({ amount, currency }: { amount: number; currency: Currency }) {
  const router = useRouter();
  const [packs, setPacks] = useState(1);
  const [state, setState] = useState<"idle" | "busy" | "open" | "activating">("idle");
  const [msg, setMsg] = useState<string | null>(null);
  async function click() {
    setMsg(null);
    setState("busy");
    try {
      const { orderId, keyId } = await post("/api/billing/topup", { packs, shown: `${Math.round(amount * packs * 100)} ${currency}` });
      await loadCheckout();
      new window.Razorpay!({
        key: keyId, order_id: orderId, name: BRAND.name, description: `${packs * TOPUP_PAGES} extra pages this month`,
        handler: () => {
          setState("activating");
          let n = 0;
          const t = setInterval(() => { router.refresh(); if (++n >= 10) { clearInterval(t); setState("idle"); setMsg("Payment received. If the pages aren't in your total yet, they will be within 10 minutes: don't pay again."); } }, 3000);
        },
        modal: { ondismiss: () => setState("idle") },
      }).open();
      setState("open");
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
      <button type="button" className="btn" onClick={click} disabled={state !== "idle"}>{state === "busy" || state === "open" ? "Please wait…" : state === "activating" ? "Adding pages…" : `Buy for ${formatPrice(amount * packs, currency)}`}</button>
      {state === "busy" && <Opening />}
      {msg && <p className="w-full text-xs text-muted" role="status">{msg}</p>}
    </div>
  );
}

/** Books dropping the bank statements add-on for the next renewal. */
export function RemoveBankButton({ plan, interval }: { plan: PlanId; interval: "month" | "year" }) {
  const [state, setState] = useState<"idle" | "busy" | "done">("idle");
  const [msg, setMsg] = useState<string | null>(null);
  async function click() {
    if (!confirm("Remove bank statements? It stays on until your next renewal.")) return;
    setState("busy");
    try {
      await post("/api/billing/change", { plan, interval, bank: false });
      setMsg("Done. The add-on ends at your next renewal.");
      setState("done");
    } catch (e) {
      setMsg((e as Error).message);
      setState("idle");
    }
  }
  return (
    <>
      <button type="button" className="btn" onClick={click} disabled={state !== "idle"}>{state === "busy" ? "Please wait…" : "Remove add-on"}</button>
      {msg && <p className="mt-2 text-xs text-muted" role="status">{msg}</p>}
    </>
  );
}

/** One-click cancel at the end of the paid period, or at once (endsNow) when a renewal failed and nothing is paid. */
export function CancelButton({ until, endsNow }: { until: string | null; endsNow: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  async function click() {
    if (!confirm(endsNow ? "Cancel your plan? Your last payment failed, so it ends right away. You won't be charged again." : until ? `Cancel your plan? You keep it until ${until}, and you won't be charged again.` : "Cancel your plan? You won't be charged again.")) return;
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

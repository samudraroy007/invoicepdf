import type { Metadata } from "next";
import { LegalPage } from "@/components/marketing/LegalPage";
import { BRAND } from "@/lib/brand";

export const metadata: Metadata = { title: "Refund and cancellation policy" };

export default function RefundPage() {
  const { name, supportEmail: email } = BRAND;
  return (
    <LegalPage title="Refund and cancellation policy">
      <section><h2>Cancel anytime in one click</h2>
        <p>{name} plans are subscriptions that renew automatically, monthly or yearly, until you cancel. To cancel, open <strong>Plan and billing</strong> in the app and click <strong>Cancel plan</strong>. You can also email <a href={`mailto:${email}`}>{email}</a> and we will cancel it for you.</p>
        <ul>
          <li>Cancelling stops all future charges straight away.</li>
          <li>You keep your paid plan, with its full page allowance, until the end of the period you already paid for.</li>
          <li>When that period ends, your plan is not renewed and your account moves to the free allowance. Your documents stay, under the normal retention rules.</li>
        </ul>
      </section>

      <section><h2>Changing plan</h2>
        <p>An upgrade starts straight away, and you pay only the difference for the rest of the current period. A downgrade, or a switch between monthly and yearly billing, starts at your next renewal.</p>
      </section>

      <section><h2>Refunds</h2>
        {/* PLACEHOLDER: replace this paragraph with your refund terms before going live. */}
        <p><strong>[PLACEHOLDER: refund terms to be written by the business owner, for example whether a new subscription can be refunded within a set number of days, how partial periods are treated, and how long a refund takes to reach the customer.]</strong></p>
        <p>To ask for a refund, email <a href={`mailto:${email}`}>{email}</a> from your account&apos;s email address with the date of the payment. Approved refunds are returned to the original payment method through Razorpay.</p>
      </section>

      <section><h2>Failed payments</h2>
        <p>If a renewal payment fails, Razorpay retries it for a short time and your plan stays active meanwhile. If every retry fails, the plan ends and no further charges are attempted.</p>
      </section>
    </LegalPage>
  );
}

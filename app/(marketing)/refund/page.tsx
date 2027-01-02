import type { Metadata } from "next";
import { LegalPage } from "@/components/marketing/LegalPage";
import { BRAND } from "@/lib/brand";

export const metadata: Metadata = { title: "Refund and cancellation policy", description: "Cancel anytime. Payments are non-refundable." };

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
        <p>An upgrade starts straight away, and you pay only the difference for the rest of the current period. Your renewal date stays the same, and the full price of the new plan is charged from then. For 36 hours before a renewal, upgrades wait until it is paid. A downgrade, or a switch between monthly and yearly billing, starts at your next renewal.</p>
        <p>If you pay in Indian rupees, or upgraded since your last renewal, your plan can&apos;t be switched that way: to move to a smaller plan or another billing period, cancel and choose the new plan when the current one ends.</p>
      </section>

      <section><h2>No refunds</h2>
        <p><strong>All payments are final and non-refundable.</strong> This covers monthly and yearly plans, add-ons and page top-ups, including:</p>
        <ul>
          <li>the rest of a period after you cancel or delete your account;</li>
          <li>pages or features you did not use;</li>
          <li>a renewal you did not cancel before it was charged.</li>
        </ul>
        <p>Every account has a free allowance, so you can try {name} with your own documents before you pay.</p>
      </section>

      <section><h2>The only exceptions</h2>
        <ul>
          <li>You were charged twice, or charged after cancelling.</li>
          <li>The law where you live gives you a right to a refund that cannot be waived.</li>
        </ul>
        <p>In these cases, email <a href={`mailto:${email}`}>{email}</a> from your account&apos;s email address with the date of the payment. The money goes back to the original payment method through Razorpay.</p>
      </section>

      <section><h2>Failed payments</h2>
        <p>If a renewal payment fails, Razorpay retries it for a short time and your plan stays active meanwhile. If every retry fails, the plan ends and no further charges are attempted.</p>
      </section>
    </LegalPage>
  );
}

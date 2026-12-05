-- Razorpay billing: the server (service_role) writes subscriptions and the webhook inbox. Browser roles keep their
-- read-own access to subscriptions (initial schema) and still get nothing on billing_events.
-- Writes: POST /api/billing/subscribe inserts the 'created' row; the verified webhook updates it; /api/billing/cancel sets
-- cancel_at_period_end. Status, plan and period change only from the webhook.

grant select, insert, update on table public.subscriptions to service_role;
grant select, insert, update on table public.billing_events to service_role;

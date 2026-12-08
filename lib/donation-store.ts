import type { Sql } from "postgres";
import type { DonationUpdate } from "./donation-webhook";

export async function recordDonation(client: Sql, update: DonationUpdate) {
  await client`
    INSERT INTO donations (
      checkout_session_id, payment_intent_id, amount_minor, currency,
      status, donor_email, completed_at, updated_at
    ) VALUES (
      ${update.checkoutSessionId}, ${update.paymentIntentId},
      ${update.amountMinor}, ${update.currency}, ${update.status},
      ${update.donorEmail}, ${update.completedAt}::timestamptz, now()
    )
    ON CONFLICT (checkout_session_id) DO UPDATE SET
      payment_intent_id = coalesce(excluded.payment_intent_id, donations.payment_intent_id),
      amount_minor = excluded.amount_minor,
      currency = excluded.currency,
      status = CASE
        WHEN donations.status = 'paid' THEN 'paid'
        WHEN excluded.status = 'pending' AND donations.status IN ('expired', 'failed')
          THEN donations.status
        ELSE excluded.status
      END,
      donor_email = coalesce(excluded.donor_email, donations.donor_email),
      completed_at = coalesce(donations.completed_at, excluded.completed_at),
      updated_at = now()
  `;
}

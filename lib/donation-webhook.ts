import type Stripe from "stripe";

const donationEvents = new Set([
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "checkout.session.expired",
]);

export type DonationUpdate = {
  checkoutSessionId: string;
  paymentIntentId: string | null;
  amountMinor: number;
  currency: string;
  status: "paid" | "pending" | "failed" | "expired";
  donorEmail: string | null;
  completedAt: string | null;
};

export function classifyDonationEvent(
  event: Stripe.Event,
  config: { liveMode: boolean; currency: string; appUrl: string },
):
  | { kind: "ignored" }
  | { kind: "invalid"; reason: string }
  | { kind: "donation"; update: DonationUpdate } {
  if (!donationEvents.has(event.type) || event.livemode !== config.liveMode)
    return { kind: "ignored" };

  const session = event.data.object as Stripe.Checkout.Session;
  if (
    session.mode !== "payment" ||
    session.metadata?.kind !== "venture-donation"
  )
    return { kind: "ignored" };

  let matchingReturnOrigin = false;
  try {
    matchingReturnOrigin =
      new URL(session.success_url || "").origin ===
      new URL(config.appUrl).origin;
  } catch {
    // Legacy sessions need their original MoziWatch return URL as attribution.
  }
  const app = session.metadata.app;
  if (app ? app !== "moziwatch" : !matchingReturnOrigin)
    return { kind: "ignored" };

  if (
    typeof session.id !== "string" ||
    !session.id.startsWith("cs_") ||
    session.id.length > 255 ||
    !Number.isSafeInteger(session.amount_total) ||
    session.amount_total === null ||
    session.amount_total < 100 ||
    session.amount_total > 50_000 ||
    session.currency !== config.currency.toLowerCase()
  )
    return { kind: "invalid", reason: "Invalid MoziWatch donation fields" };

  const paid = session.payment_status === "paid";
  const status = paid
    ? "paid"
    : event.type === "checkout.session.expired"
      ? "expired"
      : event.type === "checkout.session.async_payment_failed"
        ? "failed"
        : "pending";
  const email = session.customer_details?.email;
  return {
    kind: "donation",
    update: {
      checkoutSessionId: session.id,
      paymentIntentId:
        typeof session.payment_intent === "string"
          ? session.payment_intent
          : session.payment_intent?.id || null,
      amountMinor: session.amount_total,
      currency: session.currency,
      status,
      donorEmail:
        typeof email === "string" && email.length <= 320 ? email : null,
      completedAt: paid ? new Date(event.created * 1_000).toISOString() : null,
    },
  };
}

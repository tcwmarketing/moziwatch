import { NextResponse } from "next/server";
import type Stripe from "stripe";
import { sqlClient } from "@/db";
import { stripeClient } from "@/lib/stripe";
import { publicEnv } from "@/lib/env";
import { classifyDonationEvent } from "@/lib/donation-webhook";
import { recordDonation } from "@/lib/donation-store";

export async function POST(request: Request) {
  const signature = request.headers.get("stripe-signature");
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!signature || !webhookSecret)
    return NextResponse.json(
      { error: "Webhook is not configured." },
      { status: 400 },
    );

  let event: Stripe.Event;
  try {
    event = stripeClient().webhooks.constructEvent(
      await request.text(),
      signature,
      webhookSecret,
    );
  } catch {
    return NextResponse.json(
      { error: "Invalid webhook signature." },
      { status: 400 },
    );
  }

  const result = classifyDonationEvent(event, {
    liveMode: process.env.STRIPE_MODE === "live",
    currency: process.env.STRIPE_DONATION_CURRENCY || "cad",
    appUrl: publicEnv.appUrl,
  });
  if (result.kind === "ignored")
    return NextResponse.json({ received: true, ignored: true });
  if (result.kind === "invalid") {
    console.error("Stripe donation event rejected", {
      eventId: event.id,
      eventType: event.type,
      reason: result.reason,
    });
    return NextResponse.json(
      { error: "Invalid donation event." },
      { status: 422 },
    );
  }
  try {
    // Acknowledge only after the idempotent write commits. A 2xx before persistence
    // would lose donations if the process died; unrelated events never hit the DB.
    await recordDonation(sqlClient, result.update);
  } catch (error) {
    console.error("Stripe donation event persistence failed", {
      eventId: event.id,
      eventType: event.type,
      code:
        typeof error === "object" && error !== null && "code" in error
          ? String(error.code)
          : "unknown",
    });
    return NextResponse.json(
      { error: "Donation processing temporarily unavailable." },
      { status: 503 },
    );
  }
  return NextResponse.json({ received: true });
}

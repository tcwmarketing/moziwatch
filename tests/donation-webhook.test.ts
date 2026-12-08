import Stripe from "stripe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { classifyDonationEvent } from "@/lib/donation-webhook";

const { write } = vi.hoisted(() => ({
  write: vi.fn<(...args: unknown[]) => Promise<void>>(),
}));
vi.mock("@/db", () => ({ sqlClient: write }));
vi.mock("@/lib/env", () => ({
  publicEnv: { appUrl: "https://moziwatch.com" },
}));
vi.mock("@/lib/stripe", async () => {
  const { default: Stripe } = await import("stripe");
  return { stripeClient: () => ({ webhooks: Stripe.webhooks }) };
});
import { POST } from "@/app/api/stripe/webhook/route";

const secret = "whsec_unit_test_only_not_a_real_secret";
const config = {
  liveMode: true,
  currency: "cad",
  appUrl: "https://moziwatch.com",
};
function event(
  session: Record<string, unknown> = {},
  type = "checkout.session.completed",
) {
  return {
    id: "evt_fixture_donation",
    object: "event",
    created: 1_796_745_600,
    livemode: true,
    type,
    data: {
      object: {
        object: "checkout.session",
        id: "cs_live_fixture",
        mode: "payment",
        metadata: { app: "moziwatch", kind: "venture-donation" },
        success_url:
          "https://moziwatch.com/support/thank-you?session_id={CHECKOUT_SESSION_ID}",
        amount_total: 100,
        currency: "cad",
        payment_status: "paid",
        payment_intent: "pi_fixture",
        customer_details: { email: "donor@example.test" },
        ...session,
      },
    },
  } as unknown as Stripe.Event;
}
function request(input: Stripe.Event, signingSecret = secret) {
  const payload = JSON.stringify(input);
  const signature = Stripe.webhooks.generateTestHeaderString({
    payload,
    secret: signingSecret,
  });
  return new Request("https://moziwatch.com/api/stripe/webhook", {
    method: "POST",
    body: payload,
    headers: {
      "stripe-signature": signature,
      "content-type": "application/json",
    },
  });
}
beforeEach(() => {
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", secret);
  vi.stubEnv("STRIPE_MODE", "live");
  vi.stubEnv("STRIPE_DONATION_CURRENCY", "cad");
  write.mockReset().mockResolvedValue(undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("MoziWatch donation attribution", () => {
  it("accepts tagged one-dollar donations", () => {
    const result = classifyDonationEvent(event(), config);
    expect(result.kind).toBe("donation");
    if (result.kind !== "donation") throw new Error("Expected donation");
    expect(result.update.amountMinor).toBe(100);
    expect(result.update.completedAt).toBe(
      new Date(1_796_745_600_000).toISOString(),
    );
  });
  it("supports previously created MoziWatch sessions without app metadata", () => {
    expect(
      classifyDonationEvent(
        event({ metadata: { kind: "venture-donation" } }),
        config,
      ).kind,
    ).toBe("donation");
  });
  it.each([
    { mode: "subscription", amount_total: 100_000 },
    {
      metadata: {},
      amount_total: 100_000,
      success_url: "https://another-app.example/success",
    },
    {
      metadata: { kind: "venture-donation" },
      success_url: "https://moziwatch.com.attacker.example/success",
    },
    { metadata: { app: "another-app", kind: "venture-donation" } },
    { metadata: { kind: "venture-donation" }, success_url: null },
  ])("ignores unrelated Checkout session %# before persistence", (session) => {
    expect(classifyDonationEvent(event(session), config)).toEqual({
      kind: "ignored",
    });
  });
  it.each([0, 99, 50_001, null, 100.5])(
    "rejects invalid own donation amount %s",
    (amount_total) => {
      expect(classifyDonationEvent(event({ amount_total }), config).kind).toBe(
        "invalid",
      );
    },
  );
  it("rejects an unexpected currency for an attributed donation", () => {
    expect(classifyDonationEvent(event({ currency: "usd" }), config).kind).toBe(
      "invalid",
    );
  });
  it("ignores a signed event for the other Stripe mode", () => {
    expect(
      classifyDonationEvent({ ...event(), livemode: false }, config).kind,
    ).toBe("ignored");
  });
  it.each([
    ["checkout.session.completed", "unpaid", "pending"],
    ["checkout.session.async_payment_succeeded", "paid", "paid"],
    ["checkout.session.async_payment_failed", "unpaid", "failed"],
    ["checkout.session.expired", "unpaid", "expired"],
  ])("maps %s to %s / %s", (type, payment_status, status) => {
    const result = classifyDonationEvent(
      event({ payment_status }, type),
      config,
    );
    expect(result.kind === "donation" && result.update.status).toBe(status);
  });
});

describe("signed Stripe webhook HTTP handling", () => {
  it("returns 200 for unrelated high-value Checkout events without querying the DB", async () => {
    const response = await POST(
      request(event({ metadata: {}, amount_total: 100_000 })),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ received: true, ignored: true });
    expect(write).not.toHaveBeenCalled();
  });
  it("verifies signature before ignoring an unrelated event", async () => {
    expect(
      (await POST(request(event({ metadata: {} }), "whsec_wrong"))).status,
    ).toBe(400);
    expect(write).not.toHaveBeenCalled();
  });
  it("does not acknowledge a real donation until persistence resolves", async () => {
    let commit!: () => void;
    write.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          commit = resolve;
        }),
    );
    let acknowledged = false;
    const pending = POST(request(event())).then((response) => {
      acknowledged = true;
      return response;
    });
    await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
    expect(acknowledged).toBe(false);
    commit();
    expect((await pending).status).toBe(200);
  });
  it("returns retryable 503 and redacted diagnostics on database failure", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    write.mockRejectedValueOnce(
      Object.assign(new Error("private query data"), {
        code: "CONNECT_TIMEOUT",
      }),
    );
    expect((await POST(request(event()))).status).toBe(503);
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain(
      "private query data",
    );
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain(
      "donor@example.test",
    );
    expect(errorLog).toHaveBeenCalledWith(
      "Stripe donation event persistence failed",
      expect.objectContaining({ code: "CONNECT_TIMEOUT" }),
    );
  });
  it("does not write malformed own donations", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await POST(request(event({ amount_total: 0 })))).status).toBe(422);
    expect(write).not.toHaveBeenCalled();
  });
});

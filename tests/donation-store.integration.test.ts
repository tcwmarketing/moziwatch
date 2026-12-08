import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import postgres from "postgres";
import { assertDisposableTestDatabase } from "@/lib/test-database";
import { maintenanceDatabaseUrl } from "@/db/maintenance-url";
import { recordDonation } from "@/lib/donation-store";
import type { DonationUpdate } from "@/lib/donation-webhook";

describe.skipIf(!process.env.TEST_DATABASE_URL)(
  "donation webhook persistence",
  () => {
    it("is idempotent and preserves terminal state against late events", async () => {
      const db = postgres(
        maintenanceDatabaseUrl({
          DATABASE_URL: assertDisposableTestDatabase(),
        }),
        {
          max: 1,
          prepare: false,
          connect_timeout: 8,
        },
      );
      const rollback = new Error("rollback donation fixtures");
      try {
        await expect(
          db.begin(async (tx) => {
            // Isolated fixture, also usable on CI's empty ephemeral Postgres.
            // It shadows public.donations and disappears on rollback.
            await tx`CREATE TEMP TABLE donations (
              checkout_session_id varchar(255) UNIQUE NOT NULL,
              payment_intent_id varchar(255),
              amount_minor integer NOT NULL CHECK (amount_minor BETWEEN 100 AND 50000),
              currency varchar(3) NOT NULL,
              status varchar(30) NOT NULL DEFAULT 'pending',
              donor_email varchar(320),
              completed_at timestamptz,
              updated_at timestamptz NOT NULL DEFAULT now()
            ) ON COMMIT DROP`;
            const client = tx as unknown as postgres.Sql;
            const update: DonationUpdate = {
              checkoutSessionId: `cs_test_webhook_${randomUUID()}`,
              paymentIntentId: "pi_fixture",
              amountMinor: 100,
              currency: "cad",
              status: "pending",
              donorEmail: "fixture@example.test",
              completedAt: null,
            };
            const current = async () =>
              (
                await tx`
          SELECT status, completed_at, donor_email, payment_intent_id FROM donations
          WHERE checkout_session_id = ${update.checkoutSessionId}
        `
              )[0];
            await recordDonation(client, update);
            await recordDonation(client, { ...update, status: "expired" });
            await recordDonation(client, update);
            expect((await current()).status).toBe("expired");
            const paid = {
              ...update,
              status: "paid" as const,
              completedAt: "2026-12-08T12:00:00.000Z",
            };
            await recordDonation(client, paid);
            await recordDonation(client, paid);
            for (const status of ["pending", "expired", "failed"] as const)
              await recordDonation(client, {
                ...update,
                status,
                paymentIntentId: null,
                donorEmail: null,
              });
            const final = await current();
            expect(final.status).toBe("paid");
            expect(final.completed_at.toISOString()).toBe(paid.completedAt);
            expect(final.payment_intent_id).toBe("pi_fixture");
            expect(final.donor_email).toBe("fixture@example.test");
            const [count] =
              await tx`SELECT count(*)::int AS rows FROM donations WHERE checkout_session_id=${update.checkoutSessionId}`;
            expect(count.rows).toBe(1);
            throw rollback;
          }),
        ).rejects.toBe(rollback);
      } finally {
        await db.end({ timeout: 5 });
      }
    });
  },
);

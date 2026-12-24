import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { eq, getTableName } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { computeOverage, enqueueUsage, getOverage, reportPendingUsage, UsageReportingBlockedError } from "../usage";
import { billingCustomer, billingSubscription, billingUsageReport } from "../schema/postgres";
import { createTestDb } from "./helpers/db";
import { FakeStripe } from "../testing/fake-stripe";
import { testConfig } from "../testing/config";
import type { BillingContext } from "../types";

describe("getOverage", () => {
  const at = (iso: string) => new Date(iso);

  test("adds up the overage of one subject in the UTC month, without what will never be billed", async () => {
    const { db } = await createTestDb();
    const ctx = { db, stripe: new FakeStripe().client(), config: testConfig } as BillingContext;
    expect(await getOverage(ctx, "1", at("2026-01-20T00:00:00Z"))).toBe(0);
    for (const [sourceId, subjectId, value, occurredAt] of [
      ["before", "1", 1, "2025-12-31T23:59:59Z"],
      ["first", "1", 10, "2026-01-01T00:00:00Z"],
      ["none", "1", 0, "2026-01-02T00:00:00Z"],
      ["last", "1", 100, "2026-01-31T23:59:59Z"],
      ["after", "1", 1000, "2026-02-01T00:00:00Z"],
      ["refused", "1", 7, "2026-01-02T00:00:00Z"],
      ["too_late", "1", 7, "2026-01-02T00:00:00Z"],
      ["other", "2", 10_000, "2026-01-02T00:00:00Z"],
    ] as const) {
      await enqueueUsage(ctx, { sourceId, subjectId, value, occurredAt: at(occurredAt) });
    }
    await db.update(billingUsageReport).set({ status: "sent" }).where(eq(billingUsageReport.sourceId, "first"));
    await db.update(billingUsageReport).set({ status: "failed" }).where(eq(billingUsageReport.sourceId, "refused"));
    await db.update(billingUsageReport).set({ status: "late" }).where(eq(billingUsageReport.sourceId, "too_late"));
    expect(await getOverage(ctx, "1", at("2026-01-20T00:00:00Z"))).toBe(110);
  });

  test("an upgrade after overage gives the units it adds before more overage is billed", () => {
    // Pro used 1000 of 250, so 750 were billed. Fleet from the 20th makes the allowance 927.
    const usedBefore = 1000 - 750;
    expect(computeOverage({ allowance: 927, usedBefore, units: 677 })).toBe(0);
    expect(computeOverage({ allowance: 927, usedBefore, units: 678 })).toBe(1);
    // Overage already billed, more units, and no change: every unit is overage.
    expect(computeOverage({ allowance: 250, usedBefore, units: 30 })).toBe(30);
  });
});

describe("computeOverage", () => {
  test.each([
    // included, usedBefore, units, expected
    [250, 0, 1, 0],
    [250, 249, 1, 0],
    [250, 249, 3, 2],
    [250, 250, 7, 7],
    [250, 400, 3, 3],
    [0, 0, 5, 5],
    [250, 100, 0, 0],
  ])("included %i, used %i before, run of %i units: %i over", (included, before, units, expected) => {
    expect(computeOverage({ allowance: included, usedBefore: before, units })).toBe(expected);
  });

  test("the overage of consecutive runs adds up to the period's overage", () => {
    const runs = [100, 100, 40, 15, 1, 7, 3];
    let before = 0;
    let total = 0;
    for (const units of runs) {
      total += computeOverage({ allowance: 250, usedBefore: before, units });
      before += units;
    }
    expect(total).toBe(before - 250);
  });

  test.each([
    { allowance: -1, usedBefore: 0, units: 1 },
    { allowance: 1.5, usedBefore: 0, units: 1 },
    { allowance: 1, usedBefore: -2, units: 1 },
    { allowance: 1, usedBefore: 0, units: 0.5 },
    { allowance: 1, usedBefore: 0, units: -1 },
  ])("rejects non-integer or negative input %p", (input) => {
    expect(() => computeOverage(input)).toThrow();
  });
});

const NOW = new Date("2026-01-20T12:00:00Z");
const PERIOD_START = new Date("2026-01-01T00:00:00Z");

describe("usage outbox", () => {
  let fake: FakeStripe;
  let ctx: BillingContext;
  let close: () => Promise<void>;
  let clock: Date;

  beforeEach(async () => {
    fake = new FakeStripe();
    const t = await createTestDb();
    close = t.close;
    clock = NOW;
    ctx = { db: t.db, stripe: fake.client(), config: testConfig, now: () => clock };
    await ctx.db.insert(billingCustomer).values({ subjectId: "100", stripeCustomerId: "cus_100", livemode: false });
    await ctx.db.insert(billingSubscription).values({
      planHistory: [],
      stripeSubscriptionId: "sub_100",
      subjectId: "100",
      stripeCustomerId: "cus_100",
      status: "active",
      planKey: "pro",
      basePriceId: "price_pro",
      overagePriceId: "price_over",
      billingInterval: "month",
      billingIntervalCount: 1,
      currentPeriodStart: PERIOD_START,
      currentPeriodEnd: new Date("2026-02-01T00:00:00Z"),
      cancelAt: null,
      trialEnd: null,
      pastDueSince: null,
      livemode: false,
      syncedAt: NOW,
    });
  });
  afterEach(() => close());

  const rowFor = async (sourceId: string) =>
    (await ctx.db.select().from(billingUsageReport).where(eq(billingUsageReport.sourceId, sourceId)))[0];
  const meterCalls = () => fake.requests.filter((r) => r.path === "/v1/billing/meter_events");

  describe("enqueueUsage", () => {
    test("stores a pending row for the meter in the config", async () => {
      const r = await enqueueUsage(ctx, { sourceId: "run_1", subjectId: "100", value: 3, occurredAt: new Date("2026-01-20T11:00:00Z") });
      expect(r).toBe("enqueued");
      expect(await rowFor("run_1")).toMatchObject({
        subjectId: "100",
        eventName: "test_credits",
        value: 3,
        status: "pending",
        attempts: 0,
      });
    });

    test("a zero value is stored as skipped, so every run still has one row", async () => {
      expect(await enqueueUsage(ctx, { sourceId: "run_0", subjectId: "100", value: 0, occurredAt: NOW })).toBe("skipped");
      expect((await rowFor("run_0"))?.status).toBe("skipped");
    });

    test("the same source twice with the same value is a duplicate", async () => {
      await enqueueUsage(ctx, { sourceId: "run_1", subjectId: "100", value: 3, occurredAt: NOW });
      expect(await enqueueUsage(ctx, { sourceId: "run_1", subjectId: "100", value: 3, occurredAt: NOW })).toBe("duplicate");
      expect(await ctx.db.select().from(billingUsageReport)).toHaveLength(1);
    });

    test("the same source with a different value is a conflict and the first row stands", async () => {
      await enqueueUsage(ctx, { sourceId: "run_1", subjectId: "100", value: 3, occurredAt: NOW });
      expect(await enqueueUsage(ctx, { sourceId: "run_1", subjectId: "100", value: 9, occurredAt: NOW })).toBe("conflict");
      expect((await rowFor("run_1"))?.value).toBe(3);
    });

    test("runs inside the caller's transaction and rolls back with it", async () => {
      await expect(
        ctx.db.transaction(async (tx) => {
          await enqueueUsage({ ...ctx, db: tx }, { sourceId: "run_tx", subjectId: "100", value: 2, occurredAt: NOW });
          throw new Error("ledger insert failed");
        })
      ).rejects.toThrow("ledger insert failed");
      expect(await rowFor("run_tx")).toBeUndefined();
    });

    test.each([
      { sourceId: "", value: 1 },
      { sourceId: "x".repeat(501), value: 1 },
      { sourceId: "ok", value: 1.5 },
      { sourceId: "ok", value: -1 },
    ])("rejects %p", async ({ sourceId, value }) => {
      await expect(enqueueUsage(ctx, { sourceId, subjectId: "100", value, occurredAt: NOW })).rejects.toThrow();
    });
  });

  describe("a source id too long for Stripe's 100 characters", () => {
    const long = (end: string) => "run-".repeat(48) + end;
    const report = (sourceId: string) => enqueueUsage(ctx, { sourceId, subjectId: "100", value: 3, occurredAt: NOW });

    test("is kept in full, and sent as the app and a hash", async () => {
      await report(long("a"));
      expect((await reportPendingUsage(ctx)).sent).toBe(1);
      const hash = new Bun.CryptoHasher("sha256").update(long("a")).digest("hex");
      expect(meterCalls().map((c) => c.params.identifier)).toEqual([`test.${hash}`]);
      expect(await rowFor(long("a"))).toMatchObject({ status: "sent", identifier: `test.${hash}` });
      expect(await report(long("a"))).toBe("duplicate");
    });

    test("two that differ only at the end stay apart", async () => {
      await report(long("a"));
      await report(long("b"));
      expect((await reportPendingUsage(ctx)).sent).toBe(2);
      expect(new Set(meterCalls().map((c) => c.params.identifier)).size).toBe(2);
    });

    test("fits with the longest app name, and an id of exactly 100 with the app is not hashed", async () => {
      const app = "a".repeat(32);
      const config = { ...testConfig, app };
      await enqueueUsage({ ...ctx, config }, { sourceId: "x".repeat(500), subjectId: "100", value: 1, occurredAt: NOW });
      await enqueueUsage({ ...ctx, config }, { sourceId: "y".repeat(67), subjectId: "100", value: 1, occurredAt: NOW });
      expect((await rowFor("x".repeat(500)))!.identifier.length).toBeLessThanOrEqual(100);
      expect((await rowFor("y".repeat(67)))!.identifier).toBe(`${app}:${"y".repeat(67)}`);
    });
  });

  describe("reportPendingUsage", () => {
    test("sends one meter event per row, keyed by the source id, and marks it sent", async () => {
      const occurredAt = new Date("2026-01-20T11:00:00Z");
      await enqueueUsage(ctx, { sourceId: "run_1", subjectId: "100", value: 3, occurredAt });

      const summary = await reportPendingUsage(ctx);

      expect(summary).toEqual({ sent: 1, retry: 0, failed: 0, late: 0, needsReview: 0, blocked: 0 });
      const [call] = meterCalls();
      expect(call?.params).toEqual({
        event_name: "test_credits",
        identifier: "test:run_1",
        timestamp: String(occurredAt.getTime() / 1000),
        payload: { stripe_customer_id: "cus_100", value: "3" },
      });
      expect(call?.idempotencyKey).toStartWith("context-kit-billing/meter/test:run_1:");
      expect(await rowFor("run_1")).toMatchObject({ status: "sent", attempts: 1, sentAt: NOW, firstAttemptAt: NOW });
    });

    test("a second run sends nothing more", async () => {
      await enqueueUsage(ctx, { sourceId: "run_1", subjectId: "100", value: 3, occurredAt: NOW });
      await reportPendingUsage(ctx);
      await reportPendingUsage(ctx);
      expect(meterCalls()).toHaveLength(1);
    });

    test("skipped rows are never sent", async () => {
      await enqueueUsage(ctx, { sourceId: "run_0", subjectId: "100", value: 0, occurredAt: NOW });
      await reportPendingUsage(ctx);
      expect(meterCalls()).toHaveLength(0);
    });

    test("a transient Stripe error leaves the row pending for the next run", async () => {
      await enqueueUsage(ctx, { sourceId: "run_1", subjectId: "100", value: 3, occurredAt: NOW });
      fake.failNext((r) => r.path === "/v1/billing/meter_events", 503);

      expect((await reportPendingUsage(ctx)).retry).toBe(1);
      expect(await rowFor("run_1")).toMatchObject({ status: "pending", attempts: 1 });
      expect((await rowFor("run_1"))?.lastError).toBeTruthy();

      expect((await reportPendingUsage(ctx)).sent).toBe(1);
      expect(fake.meterEvents).toHaveLength(1);
    });

    test("when Stripe accepted the event but the response was lost, the retry does not double-bill", async () => {
      await enqueueUsage(ctx, { sourceId: "run_1", subjectId: "100", value: 3, occurredAt: NOW });
      fake.loseNextResponse((r) => r.path === "/v1/billing/meter_events");

      await reportPendingUsage(ctx);
      expect((await rowFor("run_1"))?.status).toBe("pending");
      await reportPendingUsage(ctx);

      expect(meterCalls()).toHaveLength(2);
      expect(new Set(meterCalls().map((c) => c.params.identifier))).toEqual(new Set(["test:run_1"]));
      expect(fake.meterEvents).toHaveLength(1);
      expect((await rowFor("run_1"))?.status).toBe("sent");
    });

    test("a row-level validation error marks only that row failed", async () => {
      await enqueueUsage(ctx, { sourceId: "run_1", subjectId: "100", value: 3, occurredAt: NOW });
      await enqueueUsage(ctx, { sourceId: "run_2", subjectId: "100", value: 4, occurredAt: NOW });
      fake.failNext((r) => r.path === "/v1/billing/meter_events" && r.params.identifier === "test:run_1", 400, 1, {
        error: { type: "invalid_request_error", code: "timestamp_too_far_in_past", message: "The timestamp is too far in the past." },
      });

      const summary = await reportPendingUsage(ctx);

      expect(summary).toMatchObject({ failed: 1, sent: 1 });
      expect(await rowFor("run_1")).toMatchObject({ status: "failed", lastError: "[req_fake] The timestamp is too far in the past." });
      await reportPendingUsage(ctx);
      expect(meterCalls().filter((c) => c.params.identifier === "test:run_1")).toHaveLength(1);
    });

    test("a subject with no Stripe customer waits for the mapping, and goes to needs_review if none appears", async () => {
      await enqueueUsage(ctx, { sourceId: "run_x", subjectId: "nobody", value: 3, occurredAt: NOW });
      expect((await reportPendingUsage(ctx)).retry).toBe(1);
      expect(await rowFor("run_x")).toMatchObject({ status: "pending", lastError: "no_customer" });
      clock = new Date(NOW.getTime() + 21 * 3_600_000);
      expect((await reportPendingUsage(ctx)).needsReview).toBe(1);
      expect(await rowFor("run_x")).toMatchObject({ status: "needs_review", lastError: "no_customer" });
      expect(meterCalls()).toHaveLength(0);
    });

    test("usage from before the current period's invoice grace window is marked late, not sent", async () => {
      // Default invoiceGraceHours is 1: the previous period's invoice closed at 01:00 on the 1st.
      await enqueueUsage(ctx, { sourceId: "run_old", subjectId: "100", value: 3, occurredAt: new Date("2025-12-31T22:59:59Z") });
      expect((await reportPendingUsage(ctx)).late).toBe(1);
      expect((await rowFor("run_old"))?.status).toBe("late");
      expect(meterCalls()).toHaveLength(0);
    });

    test("a paused subscription bills nothing new: usage after its period end is not sent", async () => {
      await ctx.db
        .update(billingSubscription)
        .set({ status: "paused", currentPeriodStart: new Date("2025-12-01T00:00:00Z"), currentPeriodEnd: PERIOD_START });
      await enqueueUsage(ctx, { sourceId: "run_paused", subjectId: "100", value: 3, occurredAt: new Date("2026-01-05T00:00:00Z") });
      expect((await reportPendingUsage(ctx)).failed).toBe(1);
      expect(await rowFor("run_paused")).toMatchObject({ status: "failed", lastError: "no_active_subscription" });
      expect(meterCalls()).toHaveLength(0);
    });

    test("writing a row off as late clears an earlier transient error", async () => {
      await enqueueUsage(ctx, { sourceId: "run_old", subjectId: "100", value: 3, occurredAt: new Date("2025-12-31T22:59:59Z") });
      await ctx.db.update(billingUsageReport).set({ lastError: "socket hang up" }).where(eq(billingUsageReport.sourceId, "run_old"));
      expect((await reportPendingUsage(ctx)).late).toBe(1);
      expect(await rowFor("run_old")).toMatchObject({ status: "late", lastError: null });
    });

    test("usage from the previous period is still sent while its invoice is in the grace window", async () => {
      clock = new Date("2026-01-01T00:30:00Z");
      await enqueueUsage(ctx, { sourceId: "run_edge", subjectId: "100", value: 3, occurredAt: new Date("2025-12-31T23:59:00Z") });
      expect((await reportPendingUsage(ctx)).sent).toBe(1);
    });

    test("a longer invoiceGraceHours keeps late usage billable for longer", async () => {
      ctx = { ...ctx, config: { ...testConfig, invoiceGraceHours: 24 } };
      clock = new Date("2026-01-01T20:00:00Z");
      await enqueueUsage(ctx, { sourceId: "run_24", subjectId: "100", value: 3, occurredAt: new Date("2025-12-31T23:00:00Z") });
      expect((await reportPendingUsage(ctx)).sent).toBe(1);
    });

    test("usage older than Stripe's 35-day window is marked late", async () => {
      // A long period, so only the 35-day rule can make this row late.
      clock = new Date("2026-03-01T00:00:00Z");
      await ctx.db
        .update(billingSubscription)
        .set({ currentPeriodStart: new Date("2026-01-01T00:00:00Z"), currentPeriodEnd: new Date("2026-04-01T00:00:00Z") });
      await enqueueUsage(ctx, { sourceId: "run_ancient", subjectId: "100", value: 3, occurredAt: new Date("2026-01-20T00:00:00Z") });
      expect((await reportPendingUsage(ctx)).late).toBe(1);
    });

    test("a row still unsent 20 hours after its first attempt goes to needs_review instead of being resent", async () => {
      await enqueueUsage(ctx, { sourceId: "run_1", subjectId: "100", value: 3, occurredAt: NOW });
      fake.failNext((r) => r.path === "/v1/billing/meter_events", 503);
      await reportPendingUsage(ctx);

      clock = new Date(NOW.getTime() + 20 * 3_600_000 + 1);
      expect((await reportPendingUsage(ctx)).needsReview).toBe(1);
      expect((await rowFor("run_1"))?.status).toBe("needs_review");
      expect(meterCalls()).toHaveLength(1);
    });

    test("usage from two periods back is late even while the previous invoice is still open", async () => {
      clock = new Date("2026-01-01T00:30:00Z");
      await enqueueUsage(ctx, { sourceId: "run_2back", subjectId: "100", value: 3, occurredAt: new Date("2025-11-28T00:00:00Z") });
      expect((await reportPendingUsage(ctx)).late).toBe(1);
    });

    test("each attempt has its own idempotency key; the identifier stays the same", async () => {
      // Stripe replays a key's saved result, including a 500, so reusing one key
      // would turn a single 500 into a permanent failure.
      await enqueueUsage(ctx, { sourceId: "run_1", subjectId: "100", value: 3, occurredAt: NOW });
      fake.failNext((r) => r.path === "/v1/billing/meter_events", 500);
      await reportPendingUsage(ctx);
      await reportPendingUsage(ctx);
      expect(new Set(meterCalls().map((c) => c.idempotencyKey)).size).toBe(2);
      expect(meterCalls().map((c) => c.params.identifier)).toEqual(["test:run_1", "test:run_1"]);
    });

    test("a refusal Stripe saved under its key is not replayed once the cause is fixed", async () => {
      await enqueueUsage(ctx, { sourceId: "run_1", subjectId: "100", value: 3, occurredAt: NOW });
      fake.failAndCache((r) => r.path === "/v1/billing/meter_events", 400, {
        error: { type: "invalid_request_error", code: "archived_meter", message: "The meter must be Active to submit events." },
      });
      await expect(reportPendingUsage(ctx)).rejects.toBeInstanceOf(UsageReportingBlockedError);
      // The meter is active again.
      expect((await reportPendingUsage(ctx)).sent).toBe(1);
    });

    test("usage of a period that an immediate cancellation cut short is marked failed: Stripe discards it", async () => {
      await ctx.db.update(billingSubscription).set({ status: "canceled", endedAt: new Date("2026-01-15T00:00:00Z") });
      await enqueueUsage(ctx, { sourceId: "run_cut", subjectId: "100", value: 3, occurredAt: new Date("2026-01-10T00:00:00Z") });
      await enqueueUsage(ctx, { sourceId: "run_after", subjectId: "100", value: 3, occurredAt: new Date("2026-01-16T00:00:00Z") });
      expect((await reportPendingUsage(ctx)).failed).toBe(2);
      expect(await rowFor("run_cut")).toMatchObject({ status: "failed", lastError: "canceled_without_final_invoice" });
      expect(await rowFor("run_after")).toMatchObject({ status: "failed", lastError: "no_active_subscription" });
      expect(meterCalls()).toHaveLength(0);
    });

    test("last month's usage is failed when a cancellation leaves its invoice a draft", async () => {
      // Canceled 10 minutes into the new period, while the previous invoice still takes usage.
      clock = new Date("2026-01-01T00:20:00Z");
      await ctx.db.update(billingSubscription).set({ status: "canceled", endedAt: new Date("2026-01-01T00:10:00Z") });
      await enqueueUsage(ctx, { sourceId: "run_dec", subjectId: "100", value: 3, occurredAt: new Date("2025-12-31T23:00:00Z") });
      expect((await reportPendingUsage(ctx)).failed).toBe(1);
      expect(await rowFor("run_dec")).toMatchObject({ status: "failed", lastError: "canceled_before_invoice_finalized" });
      expect(meterCalls()).toHaveLength(0);
    });

    test("a new subscription does not hide that the usage belongs to a period cut short", async () => {
      const [old] = await ctx.db.select().from(billingSubscription);
      await ctx.db.update(billingSubscription).set({ status: "canceled", endedAt: new Date("2026-01-20T11:00:00Z") });
      await ctx.db.insert(billingSubscription).values({ ...old!, stripeSubscriptionId: "sub_new", currentPeriodStart: new Date("2026-01-20T11:30:00Z") });
      await enqueueUsage(ctx, { sourceId: "run_old", subjectId: "100", value: 3, occurredAt: new Date("2026-01-20T10:55:00Z") });
      await enqueueUsage(ctx, { sourceId: "run_new", subjectId: "100", value: 3, occurredAt: new Date("2026-01-20T11:45:00Z") });
      expect(await reportPendingUsage(ctx)).toMatchObject({ failed: 1, sent: 1 });
      expect(await rowFor("run_old")).toMatchObject({ status: "failed", lastError: "canceled_without_final_invoice" });
    });

    test("a cancellation at the period end still bills that period", async () => {
      const end = new Date("2026-02-01T00:00:00Z");
      clock = new Date("2026-02-01T00:20:00Z");
      await ctx.db.update(billingSubscription).set({ status: "canceled", endedAt: end });
      await enqueueUsage(ctx, { sourceId: "run_last", subjectId: "100", value: 3, occurredAt: new Date("2026-01-31T23:00:00Z") });
      expect((await reportPendingUsage(ctx)).sent).toBe(1);
    });

    test("usage written before the subscription has synced waits instead of failing", async () => {
      await ctx.db.delete(billingSubscription);
      await enqueueUsage(ctx, { sourceId: "run_early", subjectId: "100", value: 3, occurredAt: NOW });
      expect((await reportPendingUsage(ctx)).retry).toBe(1);
      expect(await rowFor("run_early")).toMatchObject({ status: "pending", lastError: "no_subscription" });
      expect(meterCalls()).toHaveLength(0);

      await ctx.db.insert(billingSubscription).values({
        planHistory: [],
        stripeSubscriptionId: "sub_100",
        subjectId: "100",
        stripeCustomerId: "cus_100",
        status: "active",
        planKey: "pro",
        overagePriceId: "price_over",
        billingInterval: "month",
        billingIntervalCount: 1,
        currentPeriodStart: PERIOD_START,
        currentPeriodEnd: new Date("2026-02-01T00:00:00Z"),
        livemode: false,
        syncedAt: NOW,
      });
      expect((await reportPendingUsage(ctx)).sent).toBe(1);
    });

    test("usage after a canceled subscription's last period is not sent", async () => {
      await ctx.db
        .update(billingSubscription)
        .set({ status: "canceled", currentPeriodStart: new Date("2025-12-01T00:00:00Z"), currentPeriodEnd: PERIOD_START });
      await enqueueUsage(ctx, { sourceId: "run_after", subjectId: "100", value: 3, occurredAt: new Date("2026-01-05T00:00:00Z") });
      expect((await reportPendingUsage(ctx)).failed).toBe(1);
      expect(await rowFor("run_after")).toMatchObject({ status: "failed", lastError: "no_active_subscription" });
      expect(meterCalls()).toHaveLength(0);
    });

    test("usage from a canceled subscription's last period is still sent inside the final invoice's grace window", async () => {
      clock = new Date("2026-01-01T00:20:00Z");
      await ctx.db
        .update(billingSubscription)
        .set({ status: "canceled", currentPeriodStart: new Date("2025-12-01T00:00:00Z"), currentPeriodEnd: PERIOD_START });
      await enqueueUsage(ctx, { sourceId: "run_last", subjectId: "100", value: 3, occurredAt: new Date("2025-12-31T23:50:00Z") });
      expect((await reportPendingUsage(ctx)).sent).toBe(1);
    });

    test("a subscription without the overage price is not sent to", async () => {
      await ctx.db.update(billingSubscription).set({ overagePriceId: null });
      await enqueueUsage(ctx, { sourceId: "run_np", subjectId: "100", value: 3, occurredAt: NOW });
      expect((await reportPendingUsage(ctx)).failed).toBe(1);
      expect((await rowFor("run_np"))?.lastError).toBe("no_overage_price");
    });

    describe("errors that are not about the row", () => {
      // A bad key, a missing permission or a missing meter would fail every row
      // the same way. Burning rows would lose revenue to a configuration
      // mistake, so they stay pending and the reporter throws.
      const cases: [string, number, Record<string, unknown>, string][] = [
        ["an expired or rotated key (401)", 401, { error: { type: "invalid_request_error", message: "Invalid API Key provided: rk_test_****abcd" } }, "authentication"],
        ["a key without the meter event permission (403)", 403, { error: { type: "invalid_request_error", message: "The provided key 'rk_test_****abcd' does not have the required permissions for this endpoint." } }, "permission"],
        ["a missing meter (documented code)", 400, { error: { type: "invalid_request_error", code: "no_meter", message: "A meter must exist to submit events." } }, "meter"],
        ["an archived meter (documented code)", 400, { error: { type: "invalid_request_error", code: "archived_meter", message: "The meter must be Active to submit events." } }, "meter"],
        ["a missing meter (message only)", 400, { error: { type: "invalid_request_error", message: "No active meter found with event_name test_credits." } }, "meter"],
      ];

      test.each(cases)("%s leaves every row pending and throws", async (_name, status, body, reason) => {
        await enqueueUsage(ctx, { sourceId: "run_1", subjectId: "100", value: 3, occurredAt: NOW });
        await enqueueUsage(ctx, { sourceId: "run_2", subjectId: "100", value: 4, occurredAt: NOW });
        fake.failNext((r) => r.path === "/v1/billing/meter_events", status, 1, body);

        const err = await reportPendingUsage(ctx).catch((e) => e);

        expect(err).toBeInstanceOf(UsageReportingBlockedError);
        expect(err.reason).toBe(reason);
        expect(err.statusCode).toBe(status);
        // Stopped at the first row: the second was never sent.
        expect(meterCalls()).toHaveLength(1);
        for (const id of ["run_1", "run_2"]) {
          const row = await rowFor(id);
          expect(row?.status).toBe("pending");
          // Nothing reached Stripe, so the resend clock does not start.
          expect(row?.firstAttemptAt).toBeNull();
          expect(row?.attempts).toBe(0);
        }
        expect((await rowFor("run_1"))?.lastError).toContain(reason);

        // Once the configuration is fixed, the same rows go through.
        expect((await reportPendingUsage(ctx)).sent).toBe(2);
      });

      test("a 4xx the package does not recognise blocks its row, lets the other rows go, and throws", async () => {
        await ctx.db.insert(billingCustomer).values({ subjectId: "200", stripeCustomerId: "cus_200", livemode: false });
        const [sub] = await ctx.db.select().from(billingSubscription);
        await ctx.db.insert(billingSubscription).values({ ...sub!, stripeSubscriptionId: "sub_200", subjectId: "200", stripeCustomerId: "cus_200" });
        await enqueueUsage(ctx, { sourceId: "run_bad", subjectId: "100", value: 3, occurredAt: NOW });
        await enqueueUsage(ctx, { sourceId: "run_good", subjectId: "200", value: 4, occurredAt: NOW });
        fake.failNext((r) => r.params.identifier === "test:run_bad", 400, 2, {
          error: { type: "invalid_request_error", code: "brand_new_code", message: "Something new." },
        });

        const err = await reportPendingUsage(ctx).catch((e) => e);

        expect(err).toBeInstanceOf(UsageReportingBlockedError);
        expect(err).toMatchObject({ reason: "unexpected", statusCode: 400, stripeCode: "brand_new_code", summary: { sent: 1, blocked: 1 } });
        // It counts as an attempt, so the row yields to newer ones. Nothing reached Stripe, so the resend clock does not start.
        expect(await rowFor("run_bad")).toMatchObject({ status: "pending", attempts: 1, firstAttemptAt: null });
        expect((await rowFor("run_bad"))?.lastError).toContain("unexpected");

        await enqueueUsage(ctx, { sourceId: "run_new", subjectId: "200", value: 1, occurredAt: NOW });
        expect(await reportPendingUsage(ctx, { limit: 1 })).toMatchObject({ sent: 1, blocked: 0 });
        await expect(reportPendingUsage(ctx)).rejects.toBeInstanceOf(UsageReportingBlockedError);
        expect((await reportPendingUsage(ctx)).sent).toBe(1);
      });

      test("the error reports the cause that stopped the run, not an earlier error of one row", async () => {
        await enqueueUsage(ctx, { sourceId: "run_1", subjectId: "100", value: 3, occurredAt: NOW });
        await enqueueUsage(ctx, { sourceId: "run_2", subjectId: "100", value: 3, occurredAt: NOW });
        fake.failNext((r) => r.params.identifier === "test:run_1", 400, 1, { error: { type: "invalid_request_error", message: "Something new." } });
        fake.failNext((r) => r.params.identifier === "test:run_2", 401, 1, { error: { type: "invalid_request_error", message: "Expired key." } });
        expect(await reportPendingUsage(ctx).catch((e) => e)).toMatchObject({ reason: "authentication", statusCode: 401 });
      });

      test("an allowlisted row error whose message mentions a meter fails the row instead of blocking", async () => {
        await enqueueUsage(ctx, { sourceId: "run_1", subjectId: "100", value: 3, occurredAt: NOW });
        fake.failNext((r) => r.path === "/v1/billing/meter_events", 400, 1, {
          error: {
            type: "invalid_request_error",
            code: "meter_event_customer_not_found",
            message: "No active customer found for meter test_credits",
          },
        });

        const summary = await reportPendingUsage(ctx);

        expect(summary).toMatchObject({ failed: 1, blocked: 0 });
        expect(await rowFor("run_1")).toMatchObject({ status: "failed" });
      });

      test("the error message never carries the key", async () => {
        await enqueueUsage(ctx, { sourceId: "run_1", subjectId: "100", value: 3, occurredAt: NOW });
        fake.failNext((r) => r.path === "/v1/billing/meter_events", 401, 1, {
          error: { type: "invalid_request_error", message: "Invalid API Key provided: sk_test_fake" },
        });
        const err = await reportPendingUsage(ctx).catch((e) => e);
        expect(String(err.message)).not.toContain("sk_test_fake");
        expect(String((await rowFor("run_1"))?.lastError)).not.toContain("sk_test_fake");
      });

      test.each([408, 409, 429, 500, 503])("HTTP %i is transient: the row stays pending without throwing", async (status) => {
        await enqueueUsage(ctx, { sourceId: "run_1", subjectId: "100", value: 3, occurredAt: NOW });
        fake.failNext((r) => r.path === "/v1/billing/meter_events", status);
        expect((await reportPendingUsage(ctx)).retry).toBe(1);
        expect((await rowFor("run_1"))?.status).toBe("pending");
      });
    });

    describe("Stripe already holds the identifier", () => {
      test("the observed v1 refusal of a repeated identifier ends the row as sent", async () => {
        fake.duplicateStyle = "v1-message";
        await enqueueUsage(ctx, { sourceId: "run_1", subjectId: "100", value: 3, occurredAt: NOW });
        fake.loseNextResponse((r) => r.path === "/v1/billing/meter_events");
        await reportPendingUsage(ctx);

        const summary = await reportPendingUsage(ctx);

        expect(summary).toMatchObject({ sent: 1, failed: 0 });
        expect(await rowFor("run_1")).toMatchObject({ status: "sent", lastError: null });
        expect(fake.meterEvents).toHaveLength(1);
      });

      test("the documented v2 code duplicate_meter_event ends the row as sent", async () => {
        fake.duplicateStyle = "v2-code";
        await enqueueUsage(ctx, { sourceId: "run_1", subjectId: "100", value: 3, occurredAt: NOW });
        fake.loseNextResponse((r) => r.path === "/v1/billing/meter_events");
        await reportPendingUsage(ctx);
        expect((await reportPendingUsage(ctx)).sent).toBe(1);
        expect((await rowFor("run_1"))?.status).toBe("sent");
      });

      test.each([
        ["with", "An event already exists with identifier test:run.2026.."],
        ["without", "An event already exists with identifier test:run.2026."],
      ])("an identifier that itself ends with a period is matched %s Stripe's trailing period", async (_label, message) => {
        await enqueueUsage(ctx, { sourceId: "run.2026.", subjectId: "100", value: 3, occurredAt: NOW });
        fake.failNext((r) => r.path === "/v1/billing/meter_events", 400, 1, {
          error: { type: "invalid_request_error", message },
        });
        const summary = await reportPendingUsage(ctx);
        expect(summary).toMatchObject({ sent: 1, failed: 0 });
        expect((await rowFor("run.2026."))?.status).toBe("sent");
      });

      test("a refusal for the identifier minus its final period is not taken as ours", async () => {
        await enqueueUsage(ctx, { sourceId: "run.2026.", subjectId: "100", value: 3, occurredAt: NOW });
        fake.failNext((r) => r.path === "/v1/billing/meter_events", 400, 1, {
          error: { type: "invalid_request_error", message: "An event already exists with identifier test:run.2025." },
        });
        const err = await reportPendingUsage(ctx).catch((e) => e);
        expect(err).toBeInstanceOf(UsageReportingBlockedError);
      });

      test("identifiers that differ only by case are different events", async () => {
        await enqueueUsage(ctx, { sourceId: "run_abc", subjectId: "100", value: 3, occurredAt: NOW });
        fake.failNext((r) => r.path === "/v1/billing/meter_events", 400, 1, {
          error: { type: "invalid_request_error", message: "An event already exists with identifier test:run_ABC." },
        });
        await expect(reportPendingUsage(ctx)).rejects.toBeInstanceOf(UsageReportingBlockedError);
        expect((await rowFor("run_abc"))?.status).toBe("pending");
      });

      test("a refusal naming a different identifier is not taken as ours", async () => {
        await enqueueUsage(ctx, { sourceId: "run_1", subjectId: "100", value: 3, occurredAt: NOW });
        fake.failNext((r) => r.path === "/v1/billing/meter_events", 400, 1, {
          error: { type: "invalid_request_error", message: "An event already exists with identifier test:run_999." },
        });
        const err = await reportPendingUsage(ctx).catch((e) => e);
        expect(err).toBeInstanceOf(UsageReportingBlockedError);
        expect((await rowFor("run_1"))?.status).toBe("pending");
      });
    });

    describe("billing period", () => {
      test("a subscription that does not renew monthly blocks its rows loudly and leaves the rest going", async () => {
        await ctx.db.insert(billingCustomer).values({ subjectId: "200", stripeCustomerId: "cus_200", livemode: false });
        await ctx.db.insert(billingSubscription).values({
          planHistory: [],
          stripeSubscriptionId: "sub_200",
          subjectId: "200",
          stripeCustomerId: "cus_200",
          status: "active",
          planKey: "pro",
          overagePriceId: "price_over",
          billingInterval: "year",
          billingIntervalCount: 1,
          currentPeriodStart: PERIOD_START,
          currentPeriodEnd: new Date("2027-01-01T00:00:00Z"),
          livemode: false,
          syncedAt: NOW,
        });
        await enqueueUsage(ctx, { sourceId: "run_yearly", subjectId: "200", value: 3, occurredAt: NOW });
        await enqueueUsage(ctx, { sourceId: "run_monthly", subjectId: "100", value: 3, occurredAt: NOW });

        const err = await reportPendingUsage(ctx).catch((e) => e);

        expect(err).toBeInstanceOf(UsageReportingBlockedError);
        expect(err.reason).toBe("unsupported_period");
        expect(err.summary).toMatchObject({ sent: 1, blocked: 1 });
        expect(await rowFor("run_yearly")).toMatchObject({ status: "pending", lastError: expect.stringContaining("unsupported_period") });
        expect((await rowFor("run_monthly"))?.status).toBe("sent");
        expect(meterCalls().map((c) => c.params.identifier)).toEqual(["test:run_monthly"]);
      });

      test("rows blocked by an unsupported period count an attempt, so they do not starve newer rows", async () => {
        await ctx.db.insert(billingCustomer).values({ subjectId: "200", stripeCustomerId: "cus_200", livemode: false });
        await ctx.db.insert(billingSubscription).values({
          planHistory: [],
          stripeSubscriptionId: "sub_200",
          subjectId: "200",
          stripeCustomerId: "cus_200",
          status: "active",
          planKey: "pro",
          overagePriceId: "price_over",
          billingInterval: "year",
          billingIntervalCount: 1,
          currentPeriodStart: PERIOD_START,
          currentPeriodEnd: new Date("2027-01-01T00:00:00Z"),
          livemode: false,
          syncedAt: NOW,
        });
        await enqueueUsage(ctx, { sourceId: "run_y1", subjectId: "200", value: 1, occurredAt: NOW });
        await enqueueUsage(ctx, { sourceId: "run_y2", subjectId: "200", value: 1, occurredAt: NOW });
        await enqueueUsage(ctx, { sourceId: "run_fresh", subjectId: "100", value: 1, occurredAt: NOW });

        const err = await reportPendingUsage(ctx, { limit: 2 }).catch((e) => e);
        expect(err).toBeInstanceOf(UsageReportingBlockedError);
        expect(err.reason).toBe("unsupported_period");
        expect(await rowFor("run_y1")).toMatchObject({ attempts: 1, firstAttemptAt: null, status: "pending" });

        const second = await reportPendingUsage(ctx, { limit: 2 }).catch((e) => e);
        expect(meterCalls().map((c) => c.params.identifier)).toEqual(["test:run_fresh"]);
        expect((await rowFor("run_fresh"))?.status).toBe("sent");
        expect(second).toBeInstanceOf(UsageReportingBlockedError);
      });

      test.each([
        ["month", 3],
        [null, null],
      ])("interval %p x %p is refused too", async (interval, count) => {
        await ctx.db.update(billingSubscription).set({ billingInterval: interval, billingIntervalCount: count });
        await enqueueUsage(ctx, { sourceId: "run_1", subjectId: "100", value: 3, occurredAt: NOW });
        const err = await reportPendingUsage(ctx).catch((e) => e);
        expect(err?.reason).toBe("unsupported_period");
        expect(meterCalls()).toHaveLength(0);
      });
    });

    test("a database error on one row is counted as a retry and the batch goes on", async () => {
      await enqueueUsage(ctx, { sourceId: "run_a", subjectId: "100", value: 3, occurredAt: NOW });
      await enqueueUsage(ctx, { sourceId: "run_b", subjectId: "100", value: 4, occurredAt: NOW });
      let selects = 0;
      const realDb = ctx.db;
      ctx = {
        ...ctx,
        db: new Proxy(realDb, {
          get(target, prop, receiver) {
            if (prop === "select") {
              return (...args: unknown[]) => {
                // 1: the claim's subquery. 2: the first row's customer lookup.
                if (++selects === 2) throw new Error("connection reset");
                return (target.select as (...a: unknown[]) => unknown).apply(target, args);
              };
            }
            return Reflect.get(target, prop, receiver);
          },
        }),
      };

      const summary = await reportPendingUsage(ctx);

      expect(summary).toMatchObject({ retry: 1, sent: 1 });
      expect(await rowFor("run_a")).toMatchObject({ status: "pending", leaseId: null, lastError: "connection reset" });
      expect((await rowFor("run_b"))?.status).toBe("sent");
    });

    describe("previous-period window", () => {
      // A period starting on the 31st steps back to a month with 28 days.
      const startOn31 = async () => {
        clock = new Date("2026-03-31T00:30:00Z");
        await ctx.db.update(billingSubscription).set({
          currentPeriodStart: new Date("2026-03-31T00:00:00Z"),
          currentPeriodEnd: new Date("2026-04-30T00:00:00Z"),
        });
      };

      test("a period starting on the 31st still takes usage from the whole previous period", async () => {
        await startOn31();
        await enqueueUsage(ctx, { sourceId: "run_feb", subjectId: "100", value: 3, occurredAt: new Date("2026-02-28T12:00:00Z") });
        expect(await reportPendingUsage(ctx)).toMatchObject({ sent: 1, late: 0 });
      });

      test("usage from before the clamped previous start is late", async () => {
        await startOn31();
        await enqueueUsage(ctx, { sourceId: "run_old", subjectId: "100", value: 3, occurredAt: new Date("2026-02-27T23:00:00Z") });
        expect(await reportPendingUsage(ctx)).toMatchObject({ sent: 0, late: 1 });
        expect((await rowFor("run_old"))?.status).toBe("late");
      });
    });

    describe("retry ordering and lookups", () => {
      const addSubjectWithoutSubscription = async () => {
        await ctx.db.insert(billingCustomer).values({ subjectId: "300", stripeCustomerId: "cus_300", livemode: false });
      };

      test("rows waiting on a subscription sync count as attempts, so they do not starve newer rows", async () => {
        await addSubjectWithoutSubscription();
        await enqueueUsage(ctx, { sourceId: "old_1", subjectId: "300", value: 1, occurredAt: NOW });
        await enqueueUsage(ctx, { sourceId: "old_2", subjectId: "300", value: 1, occurredAt: NOW });
        await enqueueUsage(ctx, { sourceId: "fresh", subjectId: "100", value: 1, occurredAt: NOW });
        // Distinct creation times, so the order does not depend on clock resolution.
        for (const [id, at] of [["old_1", "2026-01-20T10:00:00Z"], ["old_2", "2026-01-20T10:01:00Z"], ["fresh", "2026-01-20T11:00:00Z"]] as const) {
          await ctx.db.update(billingUsageReport).set({ createdAt: new Date(at) }).where(eq(billingUsageReport.sourceId, id));
        }

        expect(await reportPendingUsage(ctx, { limit: 2 })).toMatchObject({ retry: 2, sent: 0 });
        expect(await rowFor("old_1")).toMatchObject({ status: "pending", attempts: 1, lastError: "no_subscription" });

        expect(await reportPendingUsage(ctx, { limit: 2 })).toMatchObject({ sent: 1, retry: 1 });
        expect((await rowFor("fresh"))?.status).toBe("sent");
      });

      test("a blocked configuration error does not count as an attempt", async () => {
        await enqueueUsage(ctx, { sourceId: "run_1", subjectId: "100", value: 1, occurredAt: NOW });
        fake.failNext((r) => r.path === "/v1/billing/meter_events", 401);
        await reportPendingUsage(ctx).catch(() => {});
        expect((await rowFor("run_1"))?.attempts).toBe(0);
      });

      test("customer and subscription are looked up once per subject in a run", async () => {
        for (let i = 0; i < 5; i++) {
          await enqueueUsage(ctx, { sourceId: `run_${i}`, subjectId: "100", value: 1, occurredAt: NOW });
        }
        const tables: string[] = [];
        ctx = {
          ...ctx,
          db: new Proxy(ctx.db, {
            get(target, prop, receiver) {
              if (prop !== "select") return Reflect.get(target, prop, receiver);
              return (...args: unknown[]) => {
                const q = (target.select as (...a: unknown[]) => any).apply(target, args);
                return new Proxy(q, {
                  get(qt, qp) {
                    if (qp === "from") {
                      return (table: never) => {
                        tables.push(getTableName(table));
                        return qt.from(table);
                      };
                    }
                    return Reflect.get(qt, qp, qt);
                  },
                });
              };
            },
          }),
        };

        expect((await reportPendingUsage(ctx)).sent).toBe(5);
        expect(tables.filter((t) => t === "billing_customer")).toHaveLength(1);
        expect(tables.filter((t) => t === "billing_subscription")).toHaveLength(1);
      });
    });

    test("the clock is read per row, so a slow batch moves past the invoice grace window", async () => {
      // Run start and the first row are inside the grace hour; the second row is not.
      const times = ["2026-01-01T00:30:00Z", "2026-01-01T00:30:00Z", "2026-01-01T01:30:00Z"].map((t) => new Date(t));
      let i = 0;
      ctx = { ...ctx, now: () => times[Math.min(i++, times.length - 1)]! };
      const occurredAt = new Date("2025-12-31T23:50:00Z");
      await enqueueUsage(ctx, { sourceId: "run_a", subjectId: "100", value: 1, occurredAt });
      await enqueueUsage(ctx, { sourceId: "run_b", subjectId: "100", value: 1, occurredAt });

      expect(await reportPendingUsage(ctx)).toMatchObject({ sent: 1, late: 1 });
      expect(await rowFor("run_a")).toMatchObject({ status: "sent", sentAt: times[1] });
      expect((await rowFor("run_b"))?.status).toBe("late");
    });

    describe("leases", () => {
      test("Stripe is called outside any database transaction", async () => {
        let inTransaction = null as boolean | null;
        const realTransaction = ctx.db.transaction.bind(ctx.db);
        let depth = 0;
        ctx = {
          ...ctx,
          db: new Proxy(ctx.db, {
            get(target, prop, receiver) {
              if (prop === "transaction") {
                return async (fn: (tx: unknown) => Promise<unknown>) => {
                  depth++;
                  try {
                    return await realTransaction(fn as never);
                  } finally {
                    depth--;
                  }
                };
              }
              return Reflect.get(target, prop, receiver);
            },
          }),
        };
        const realFetch = fake.fetch;
        (fake as { fetch: typeof fake.fetch }).fetch = async (input, init) => {
          inTransaction = depth > 0;
          return realFetch(input, init);
        };
        ctx = { ...ctx, stripe: fake.client() };
        await enqueueUsage(ctx, { sourceId: "run_1", subjectId: "100", value: 3, occurredAt: NOW });
        await reportPendingUsage(ctx);
        expect(inTransaction).toBe(false);
      });

      test("releases only the rows this run claimed, by primary key", async () => {
        await enqueueUsage(ctx, { sourceId: "run_1", subjectId: "100", value: 3, occurredAt: NOW });
        const releases: string[] = [];
        const realDb = ctx.db;
        ctx = {
          ...ctx,
          db: new Proxy(realDb, {
            get(target, prop, receiver) {
              if (prop !== "update") return Reflect.get(target, prop, receiver);
              return (table: any) => {
                const b = target.update(table);
                return {
                  set: (values: Record<string, unknown>) => {
                    const q = b.set(values);
                    const keys = Object.keys(values).sort().join(",");
                    if (keys !== "leaseExpiresAt,leaseId" || values.leaseId !== null) return q;
                    return {
                      where: (cond: any) => {
                        releases.push(new PgDialect().sqlToQuery(cond).sql);
                        return (q as any).where(cond);
                      },
                    };
                  },
                };
              };
            },
          }),
        };

        await reportPendingUsage(ctx);

        expect(releases).toHaveLength(1);
        expect(releases[0]).toContain('"source_id" in');
      });

      test("a run that claims nothing issues no release statement", async () => {
        const releases: unknown[] = [];
        const realDb = ctx.db;
        ctx = {
          ...ctx,
          db: new Proxy(realDb, {
            get(target, prop, receiver) {
              if (prop !== "update") return Reflect.get(target, prop, receiver);
              return (table: any) => {
                const b = target.update(table);
                return {
                  set: (values: Record<string, unknown>) => {
                    if (Object.keys(values).sort().join(",") === "leaseExpiresAt,leaseId" && values.leaseId === null) {
                      releases.push(values);
                    }
                    return b.set(values);
                  },
                };
              };
            },
          }),
        };
        await reportPendingUsage(ctx);
        expect(releases).toHaveLength(0);
      });

      test("a row leased by another reporter is untouched by this run's release", async () => {
        await enqueueUsage(ctx, { sourceId: "run_1", subjectId: "100", value: 3, occurredAt: NOW });
        await enqueueUsage(ctx, { sourceId: "run_other", subjectId: "100", value: 3, occurredAt: NOW });
        const until = new Date(NOW.getTime() + 60_000);
        await ctx.db
          .update(billingUsageReport)
          .set({ leaseId: "other-reporter", leaseExpiresAt: until })
          .where(eq(billingUsageReport.sourceId, "run_other"));
        await reportPendingUsage(ctx);
        expect(await rowFor("run_other")).toMatchObject({ leaseId: "other-reporter", leaseExpiresAt: until });
      });

      test("a customer mapping that disagrees with the subscription's customer is not sent to", async () => {
        await enqueueUsage(ctx, { sourceId: "run_1", subjectId: "100", value: 3, occurredAt: NOW });
        await ctx.db.update(billingCustomer).set({ stripeCustomerId: "cus_moved" }).where(eq(billingCustomer.subjectId, "100"));

        const summary = await reportPendingUsage(ctx);

        expect(meterCalls()).toHaveLength(0);
        expect(summary).toMatchObject({ sent: 0, retry: 1 });
        expect(await rowFor("run_1")).toMatchObject({
          status: "pending",
          lastError: "customer_mismatch",
          attempts: 1,
          leaseId: null,
        });
      });

      test("a row under another reporter's live lease is not picked up", async () => {
        await enqueueUsage(ctx, { sourceId: "run_1", subjectId: "100", value: 3, occurredAt: NOW });
        await ctx.db
          .update(billingUsageReport)
          .set({ leaseId: "other-reporter", leaseExpiresAt: new Date(NOW.getTime() + 60_000) });
        expect((await reportPendingUsage(ctx)).sent).toBe(0);
        expect(meterCalls()).toHaveLength(0);
      });

      test("a row whose lease expired (its reporter crashed) is picked up again", async () => {
        await enqueueUsage(ctx, { sourceId: "run_1", subjectId: "100", value: 3, occurredAt: NOW });
        await ctx.db
          .update(billingUsageReport)
          .set({ leaseId: "crashed-reporter", leaseExpiresAt: new Date(NOW.getTime() - 1) });
        expect((await reportPendingUsage(ctx)).sent).toBe(1);
        expect(await rowFor("run_1")).toMatchObject({ status: "sent", leaseId: null, leaseExpiresAt: null });
      });

      test("a reporter whose lease was taken over cannot overwrite the new holder's result", async () => {
        await enqueueUsage(ctx, { sourceId: "run_1", subjectId: "100", value: 3, occurredAt: NOW });
        // While this reporter waits on Stripe, its lease expires and another
        // reporter claims and finishes the row.
        const realFetch = fake.fetch;
        (fake as { fetch: typeof fake.fetch }).fetch = async (input, init) => {
          await ctx.db
            .update(billingUsageReport)
            .set({ leaseId: "newer-reporter", status: "sent", lastError: null });
          return new Response(JSON.stringify({ error: { type: "api_error", message: "slow" } }), { status: 500 });
        };
        ctx = { ...ctx, stripe: fake.client() };
        await reportPendingUsage(ctx);
        expect(await rowFor("run_1")).toMatchObject({ status: "sent", leaseId: "newer-reporter", lastError: null });
        (fake as { fetch: typeof fake.fetch }).fetch = realFetch;
      });

      test("a reporter that lost its lease before the attempt update does not call Stripe", async () => {
        await enqueueUsage(ctx, { sourceId: "run_1", subjectId: "100", value: 3, occurredAt: NOW });
        const realDb = ctx.db;
        const takeOver = () =>
          realDb.update(billingUsageReport).set({ leaseId: "newer-reporter", leaseExpiresAt: new Date(NOW.getTime() + 60_000) });
        const delayed = (q: any) =>
          new Proxy(q, {
            get(target, prop, receiver) {
              if (prop === "then") return (res: any, rej: any) => takeOver().then(() => target.then(res, rej));
              if (prop === "returning")
                return (...a: unknown[]) => {
                  const r = target.returning(...a);
                  return { then: (res: any, rej: any) => takeOver().then(() => r.then(res, rej)) };
                };
              return Reflect.get(target, prop, receiver);
            },
          });
        ctx = {
          ...ctx,
          db: new Proxy(realDb, {
            get(target, prop, receiver) {
              if (prop !== "update") return Reflect.get(target, prop, receiver);
              return (table: any) => {
                const b = target.update(table);
                return {
                  set: (values: Record<string, unknown>) => {
                    const q = b.set(values);
                    if (!("attempts" in values) || "leaseId" in values) return q;
                    return { where: (...a: unknown[]) => delayed((q as any).where(...a)) };
                  },
                };
              };
            },
          }),
        };

        const summary = await reportPendingUsage(ctx);

        expect(meterCalls()).toHaveLength(0);
        expect(summary).toMatchObject({ sent: 0, retry: 1 });
        expect(await rowFor("run_1")).toMatchObject({ status: "pending", leaseId: "newer-reporter" });
      });
    });

    test("a source id that cannot go into a request header is refused when it is enqueued", async () => {
      await expect(enqueueUsage(ctx, { sourceId: "run_日本", subjectId: "100", value: 1, occurredAt: NOW })).rejects.toThrow(/ASCII/);
    });

    test("respects the batch limit", async () => {
      for (let i = 0; i < 5; i++) {
        await enqueueUsage(ctx, { sourceId: `run_${i}`, subjectId: "100", value: 1, occurredAt: NOW });
      }
      expect((await reportPendingUsage(ctx, { limit: 2 })).sent).toBe(2);
      expect((await reportPendingUsage(ctx, { limit: 10 })).sent).toBe(3);
    });
  });
});

import { describe, test, expect, beforeEach } from "bun:test";
import { getBillingStatus } from "../status";
import { billingSubscription } from "../schema/postgres";
import { createTestDb } from "./helpers/db";
import { FakeStripe } from "../testing/fake-stripe";
import { noFreePlanConfig, testConfig } from "../testing/config";
import type { BillingContext } from "../types";

const NOW = new Date("2026-01-20T00:00:00Z");
const DAY = 86_400_000;
const START = new Date("2026-01-01T00:00:00Z");
const END = new Date("2026-02-01T00:00:00Z");

let ctx: BillingContext;
let fake: FakeStripe;
beforeEach(async () => {
  const { db } = await createTestDb();
  fake = new FakeStripe();
  ctx = { db, stripe: fake.client(), config: noFreePlanConfig, now: () => NOW };
});

async function store(overrides: Partial<typeof billingSubscription.$inferInsert> = {}) {
  await ctx.db.insert(billingSubscription).values({
    stripeSubscriptionId: "sub_1",
    subjectId: "1",
    stripeCustomerId: "cus_1",
    status: "active",
    planKey: "pro",
    planHistory: [{ plan: "pro", from: START.toISOString() }],
    currentPeriodStart: START,
    currentPeriodEnd: END,
    livemode: false,
    syncedAt: NOW,
    ...overrides,
  });
}

describe("getBillingStatus", () => {
  test("a paying subject: plan, period and included units, from the local tables only", async () => {
    await store();
    expect(await getBillingStatus(ctx, "1")).toEqual({
      subjectId: "1",
      plan: "pro",
      includedUnits: 250,
      allowance: 250,
      paid: true,
      reason: "subscription",
      status: "active",
      currentPeriodStart: START,
      currentPeriodEnd: END,
      cancelAt: null,
      inGracePeriod: false,
      graceEndsAt: null,
    });
    expect(fake.requests).toHaveLength(0);
  });

  test("in the month a plan starts, the allowance is its share of the month and includedUnits stays the full plan", async () => {
    // 16 of 31 days of 250 units: 129.03, rounded down.
    await store({ planHistory: [{ plan: "pro", from: "2026-01-16T00:00:00.000Z" }] });
    expect(await getBillingStatus(ctx, "1")).toMatchObject({ plan: "pro", includedUnits: 250, allowance: 129 });
  });

  test("a subscription set to cancel keeps its plan and says when it ends", async () => {
    await store({ cancelAt: END });
    expect(await getBillingStatus(ctx, "1")).toMatchObject({ plan: "pro", status: "active", cancelAt: END });
  });

  test("past_due inside the grace period: still the plan, with the deadline", async () => {
    await store({ status: "past_due", pastDueSince: new Date(NOW.getTime() - 3 * DAY) });
    expect(await getBillingStatus(ctx, "1")).toMatchObject({
      plan: "pro",
      status: "past_due",
      inGracePeriod: true,
      graceEndsAt: new Date(NOW.getTime() + 4 * DAY),
    });
  });

  test("past_due after the deadline: no plan, not in grace, and the deadline that passed", async () => {
    await store({ status: "past_due", pastDueSince: new Date(NOW.getTime() - 8 * DAY) });
    expect(await getBillingStatus(ctx, "1")).toMatchObject({
      plan: null,
      includedUnits: 0,
      reason: "grace_expired",
      status: "past_due",
      inGracePeriod: false,
      graceEndsAt: new Date(NOW.getTime() - DAY),
    });
  });

  test("an unknown price inside the grace period is not a grace period: no plan applies", async () => {
    await store({ status: "past_due", planKey: null, pastDueSince: new Date(NOW.getTime() - DAY) });
    expect(await getBillingStatus(ctx, "1")).toMatchObject({ plan: null, reason: "unknown_plan", inGracePeriod: false });
  });

  test("a canceled subscription is reported as such, with no plan", async () => {
    await store({ status: "canceled" });
    expect(await getBillingStatus(ctx, "1")).toMatchObject({ plan: null, paid: false, reason: "inactive", status: "canceled" });
  });

  test("a subject that never subscribed: null status and dates, and the fallback plan when there is one", async () => {
    const none = { status: null, currentPeriodStart: null, currentPeriodEnd: null, cancelAt: null, inGracePeriod: false, graceEndsAt: null, reason: "no_subscription" };
    expect(await getBillingStatus(ctx, "2")).toMatchObject({ ...none, plan: null, includedUnits: 0 });
    expect(await getBillingStatus({ ...ctx, config: testConfig }, "2")).toMatchObject({ ...none, plan: "free", includedUnits: 50, paid: false });
  });
});

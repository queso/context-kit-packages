import { describe, test, expect, beforeEach } from "bun:test";
import { eq } from "drizzle-orm";
import { changePlan, previewPlanChange, PlanChangeError, type PlanChangeRefusal } from "../plan-change";
import { getEntitlement } from "../entitlement";
import { syncSubscription } from "../subscriptions";
import { billingCustomer, billingSubscription } from "../schema/postgres";
import { createTestDb } from "./helpers/db";
import { FakeStripe, type SubscriptionSpec } from "../testing/fake-stripe";
import { testConfig } from "../testing/config";
import type { BillingContext } from "../types";

// 2026-01-16T12:00:00Z is exactly half of January's 31 days, so prorations are half a month.
const HALFWAY = Date.UTC(2026, 0, 16, 12) / 1000;
let fake: FakeStripe;
let ctx: BillingContext;

beforeEach(async () => {
  fake = new FakeStripe();
  fake.now = HALFWAY;
  const { db } = await createTestDb();
  ctx = { db, stripe: fake.client(), config: testConfig, now: () => new Date(HALFWAY * 1000) };
  fake.addPrice({ id: "price_pro", lookupKey: "test_pro_monthly", unitAmount: 2900 });
  fake.addPrice({ id: "price_team", lookupKey: "test_team_monthly", unitAmount: 7900 });
  fake.addPrice({ id: "price_fleet", lookupKey: "test_fleet_monthly", unitAmount: 19900 });
  fake.addPrice({ id: "price_over", lookupKey: "test_credit_overage", usageType: "metered", unitAmount: 12 });
});

async function subscribed(overrides: Partial<SubscriptionSpec> = {}) {
  fake.putCustomer("cus_1", { subject_id: "100" });
  await ctx.db.insert(billingCustomer).values({ subjectId: "100", stripeCustomerId: "cus_1", livemode: false }).onConflictDoNothing();
  const spec: SubscriptionSpec = { id: "sub_1", customer: "cus_1", status: "active", priceIds: ["price_pro", "price_over"], ...overrides };
  fake.putSubscription(spec);
  await syncSubscription(ctx, spec.id);
  fake.requests.length = 0;
}

const isUpdate = (r: { method: string; path: string }) => r.method === "POST" && r.path.startsWith("/v1/subscriptions/");
const updates = () => fake.requests.filter(isUpdate);
const stripeItems = (id = "sub_1") =>
  (fake.subscriptions.get(id)!.items as { data: { id: string; price: { id: string }; current_period_start: number; current_period_end: number }[] }).data;
const localRow = async () => (await ctx.db.select().from(billingSubscription).where(eq(billingSubscription.stripeSubscriptionId, "sub_1")))[0]!;

async function refusal(promise: Promise<unknown>): Promise<PlanChangeError> {
  const err = await promise.then(
    () => undefined,
    (e: unknown) => e
  );
  if (!(err instanceof PlanChangeError)) throw new Error(`expected a PlanChangeError, got ${String(err)}`);
  return err;
}

describe("changePlan", () => {
  test("an upgrade swaps only the licensed item, prorates, and applies locally at once", async () => {
    await subscribed();
    const before = stripeItems();

    const result = await changePlan(ctx, { subjectId: "100", plan: "team", unitsUsed: 0 });

    expect(result).toEqual({ subscriptionId: "sub_1", fromPlan: "pro", toPlan: "team", synced: true });
    // The whole request: anything more could move the anchor or touch the metered item.
    expect(updates().map((r) => r.params)).toEqual([
      { items: [{ id: before[0]!.id, price: "price_team", quantity: "1" }], proration_behavior: "create_prorations" },
    ]);
    const after = stripeItems();
    expect(after).toHaveLength(2);
    expect(after[0]).toMatchObject({ id: before[0]!.id, price: { id: "price_team" } });
    expect(after[1]).toEqual(before[1]!);
    expect(after.map((i) => [i.current_period_start, i.current_period_end])).toEqual(
      before.map((i) => [i.current_period_start, i.current_period_end])
    );
    expect(await localRow()).toMatchObject({ planKey: "team", basePriceId: "price_team", overagePriceId: "price_over" });
    expect(await getEntitlement(ctx, "100")).toMatchObject({ plan: "team", includedUnits: 750, paid: true });
  });

  test("a downgrade applies at once too", async () => {
    await subscribed({ priceIds: ["price_fleet", "price_over"] });
    expect(await changePlan(ctx, { subjectId: "100", plan: "pro", unitsUsed: 0 })).toMatchObject({ fromPlan: "fleet", toPlan: "pro" });
    expect(updates()[0]?.params.proration_behavior).toBe("create_prorations");
    expect(await getEntitlement(ctx, "100")).toMatchObject({ plan: "pro", includedUnits: 250 });
  });

  test("the metered item is recognised in any position", async () => {
    await subscribed({ priceIds: ["price_over", "price_pro"] });
    await changePlan(ctx, { subjectId: "100", plan: "team", unitsUsed: 0 });
    expect(stripeItems().map((i) => i.price.id)).toEqual(["price_over", "price_team"]);
  });

  test("a trialing subscription can change plan", async () => {
    await subscribed({ status: "trialing" });
    expect(await changePlan(ctx, { subjectId: "100", plan: "team", unitsUsed: 0 })).toMatchObject({ toPlan: "team" });
  });

  test("switching back and forth within a day applies every change", async () => {
    await subscribed();
    // Stripe replays the saved response of a repeated idempotency key for 24 hours, so a
    // key built only from the two plans would turn the third change into a no-op.
    for (const plan of ["team", "pro", "team"]) {
      await changePlan(ctx, { subjectId: "100", plan, unitsUsed: 0 });
      expect(stripeItems()[0]!.price.id).toBe(`price_${plan}`);
      expect((await localRow()).planKey).toBe(plan);
    }
    const keys = updates().map((r) => r.idempotencyKey);
    expect(keys.every((k) => k?.startsWith("context-kit-billing:plan:sub_1:"))).toBe(true);
    expect(new Set(keys).size).toBe(3);
  });

  test("two concurrent identical changes update Stripe once", async () => {
    await subscribed();
    const results = await Promise.allSettled([
      changePlan(ctx, { subjectId: "100", plan: "team", unitsUsed: 0 }),
      changePlan(ctx, { subjectId: "100", plan: "team", unitsUsed: 0 }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const lost = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(lost.reason).toMatchObject({ reason: "current_plan" });
    expect(updates()).toHaveLength(1);
  });

  test.each([
    ["a 500 after Stripe made the change", () => fake.loseNextResponse(isUpdate)],
    ["a dropped connection after Stripe made the change", () => fake.failNetwork(isUpdate, true)],
  ])("%s is reported as the change it was", async (_name, arm) => {
    await subscribed();
    arm();
    expect(await changePlan(ctx, { subjectId: "100", plan: "team", unitsUsed: 0 })).toMatchObject({ toPlan: "team", synced: true });
    expect(updates()).toHaveLength(1);
    expect((await localRow()).planKey).toBe("team");
  });

  test("an update that never reached Stripe is an error, changes nothing, and can be retried", async () => {
    await subscribed();
    fake.failNetwork(isUpdate);
    await expect(changePlan(ctx, { subjectId: "100", plan: "team", unitsUsed: 0 })).rejects.toThrow();
    expect((await localRow()).planKey).toBe("pro");
    expect(await changePlan(ctx, { subjectId: "100", plan: "team", unitsUsed: 0 })).toMatchObject({ toPlan: "team" });
  });

  test("an update Stripe refuses is an error and changes nothing", async () => {
    await subscribed();
    fake.failNext(isUpdate, 402, 1, { error: { type: "card_error", code: "card_declined", message: "declined" } });
    await expect(changePlan(ctx, { subjectId: "100", plan: "team", unitsUsed: 0 })).rejects.toThrow(/declined/);
    expect(stripeItems()[0]!.price.id).toBe("price_pro");
    expect((await localRow()).planKey).toBe("pro");
  });

  test("a re-sync that fails after the change does not report the change as failed", async () => {
    await subscribed();
    fake.failNext((r) => updates().length > 0 && r.method === "GET" && r.path === "/v1/subscriptions/sub_1");
    expect(await changePlan(ctx, { subjectId: "100", plan: "team", unitsUsed: 0 })).toEqual({
      subscriptionId: "sub_1",
      fromPlan: "pro",
      toPlan: "team",
      synced: false,
    });
    expect(stripeItems()[0]!.price.id).toBe("price_team");
  });

  describe("refuses", () => {
    async function expectRefused(input: { subjectId: string; plan: string; unitsUsed: number }, reason: PlanChangeRefusal) {
      const err = await refusal(changePlan(ctx, input));
      expect(err.reason).toBe(reason);
      expect((await refusal(previewPlanChange(ctx, input))).reason).toBe(reason);
      expect(updates()).toHaveLength(0);
      expect(fake.requests.some((r) => r.path === "/v1/invoices/create_preview")).toBe(false);
      return err;
    }

    test.each(["enterprise", "toString", "free", ""])("a plan that cannot be bought (%p), without calling Stripe", async (plan) => {
      await subscribed();
      await expectRefused({ subjectId: "100", plan, unitsUsed: 0 }, "unknown_plan");
      expect(fake.requests).toHaveLength(0);
    });

    test("the current plan", async () => {
      await subscribed();
      await expectRefused({ subjectId: "100", plan: "pro", unitsUsed: 0 }, "current_plan");
    });

    test("the current plan on a grandfathered price", async () => {
      fake.addPrice({ id: "price_pro_2025", lookupKey: null, unitAmount: 1900, metadata: { plan_key: "pro" } });
      await subscribed({ priceIds: ["price_pro_2025", "price_over"] });
      await expectRefused({ subjectId: "100", plan: "pro", unitsUsed: 0 }, "current_plan");
    });

    test("the current plan, and refreshes a local row that still names the old one", async () => {
      await subscribed();
      fake.putSubscription({ id: "sub_1", customer: "cus_1", status: "active", priceIds: ["price_team", "price_over"] });
      expect((await refusal(changePlan(ctx, { subjectId: "100", plan: "team", unitsUsed: 0 }))).reason).toBe("current_plan");
      expect((await localRow()).planKey).toBe("team");
    });

    test("a subject that has never been a customer", async () => {
      const err = await expectRefused({ subjectId: "404", plan: "team", unitsUsed: 0 }, "no_active_subscription");
      expect(err.status).toBeNull();
    });

    test("a customer without a subscription", async () => {
      fake.putCustomer("cus_1", { subject_id: "100" });
      await ctx.db.insert(billingCustomer).values({ subjectId: "100", stripeCustomerId: "cus_1", livemode: false });
      await expectRefused({ subjectId: "100", plan: "team", unitsUsed: 0 }, "no_active_subscription");
    });

    test.each(["past_due", "unpaid", "canceled", "incomplete", "incomplete_expired", "paused"] as const)(
      "a %s subscription, naming its status",
      async (status) => {
        await subscribed({ status });
        const err = await expectRefused({ subjectId: "100", plan: "team", unitsUsed: 0 }, "no_active_subscription");
        expect(err.status).toBe(status);
      }
    );

    test("two active subscriptions, instead of guessing which one to change", async () => {
      await subscribed();
      fake.putSubscription({ id: "sub_2", customer: "cus_1", status: "active", priceIds: ["price_team", "price_over"] });
      await expectRefused({ subjectId: "100", plan: "fleet", unitsUsed: 0 }, "unsupported_subscription");
    });

    test("a subscription with two licensed items", async () => {
      fake.addPrice({ id: "price_addon", lookupKey: "addon" });
      await subscribed({ priceIds: ["price_pro", "price_addon", "price_over"] });
      await expectRefused({ subjectId: "100", plan: "team", unitsUsed: 0 }, "unsupported_subscription");
    });

    test("a subscription driven by a schedule, which would undo the change at its next phase", async () => {
      await subscribed();
      fake.subscriptions.get("sub_1")!.schedule = "sub_sched_1";
      await expectRefused({ subjectId: "100", plan: "team", unitsUsed: 0 }, "unsupported_subscription");
    });

    test("a target price with another interval, which would move the billing anchor", async () => {
      await subscribed();
      (fake.prices.get("price_team")!.recurring as Record<string, unknown>).interval = "year";
      await expectRefused({ subjectId: "100", plan: "team", unitsUsed: 0 }, "unsupported_subscription");
    });
  });
});

describe("previewPlanChange", () => {
  test("an upgrade gives the net proration and the next invoice, and changes nothing", async () => {
    await subscribed();
    const itemsBefore = JSON.stringify(stripeItems());

    const preview = await previewPlanChange(ctx, { subjectId: "100", plan: "team", unitsUsed: 0 });

    expect(preview).toEqual({
      subscriptionId: "sub_1",
      fromPlan: "pro",
      toPlan: "team",
      allowance: 500, // half a month of 250 and half of 750
      currency: "usd",
      prorationAmount: 2500, // half of 7900 - 2900
      nextInvoiceTotal: 10400, // 7900 for February, plus the proration
      nextInvoiceAt: new Date("2026-02-01T00:00:00Z"),
    });
    const [req] = fake.requests.filter((r) => r.path === "/v1/invoices/create_preview");
    expect(req?.params).toEqual({
      customer: "cus_1",
      subscription: "sub_1",
      subscription_details: { items: [{ id: "si_sub_1_0", price: "price_team", quantity: "1" }], proration_behavior: "create_prorations" },
    });
    expect(updates()).toHaveLength(0);
    expect(JSON.stringify(stripeItems())).toBe(itemsBefore);
    expect((await localRow()).planKey).toBe("pro");
  });

  test("a downgrade is a negative amount, which is credited on the next invoice", async () => {
    await subscribed({ priceIds: ["price_team", "price_over"] });
    expect(await previewPlanChange(ctx, { subjectId: "100", plan: "pro", unitsUsed: 0 })).toMatchObject({ prorationAmount: -2500, nextInvoiceTotal: 400 });
  });

  test("prorations of an earlier change are in the invoice total but not in this change's amount", async () => {
    await subscribed();
    await changePlan(ctx, { subjectId: "100", plan: "team", unitsUsed: 0 });
    expect(await previewPlanChange(ctx, { subjectId: "100", plan: "fleet", unitsUsed: 0 })).toMatchObject({
      prorationAmount: 6000, // half of 19900 - 7900
      nextInvoiceTotal: 19900 + 6000 + 2500,
    });
  });

  test("lines the preview does not embed are fetched, so the amount is complete", async () => {
    await subscribed();
    fake.previewLinesEmbedded = 1;
    expect(await previewPlanChange(ctx, { subjectId: "100", plan: "team", unitsUsed: 0 })).toMatchObject({ prorationAmount: 2500 });
  });

  test("the preview's proration is what the change then adds to the next invoice", async () => {
    await subscribed();
    const { prorationAmount } = await previewPlanChange(ctx, { subjectId: "100", plan: "fleet", unitsUsed: 0 });
    await changePlan(ctx, { subjectId: "100", plan: "fleet", unitsUsed: 0 });
    const charged = fake.pendingProrations.get("sub_1")!.reduce((sum, l) => sum + Number(l.amount), 0);
    expect(charged).toBe(prorationAmount);
  });
});

test("a quantity above 1 is kept, in the preview and in the change", async () => {
  await subscribed({ quantity: 3 });
  const preview = await previewPlanChange(ctx, { subjectId: "100", plan: "team", unitsUsed: 0 });
  // Half a month of three times the difference between 7900 and 2900.
  expect(preview.prorationAmount).toBe(7500);

  await changePlan(ctx, { subjectId: "100", plan: "team", unitsUsed: 0 });
  expect(stripeItems()[0]).toMatchObject({ price: { id: "price_team" }, quantity: 3 });
});

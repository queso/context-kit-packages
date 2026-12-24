import { describe, test, expect, beforeEach } from "bun:test";
import { eq } from "drizzle-orm";
import { proratedAllowance, type Holding } from "../allowance";
import { getEntitlement } from "../entitlement";
import { changePlan, previewPlanChange, PlanChangeError } from "../plan-change";
import { reconcile } from "../reconcile";
import { getBillingStatus } from "../status";
import { syncSubscription } from "../subscriptions";
import { processEvent } from "../webhooks";
import { billingCustomer, billingSubscription } from "../schema/postgres";
import { createTestDb } from "./helpers/db";
import { FakeStripe, type SubscriptionSpec } from "../testing/fake-stripe";
import { noFreePlanConfig, testConfig } from "../testing/config";
import eventFixture from "../testing/fixtures/event.json";
import type { BillingContext } from "../types";

const unix = (iso: string) => Date.parse(iso) / 1000;
const holding = (history: [string | null, string][], rest: Partial<Holding> = {}): Holding => ({
  history: history.map(([plan, from]) => ({ plan, from: new Date(from).toISOString() })),
  cancelAt: null,
  unpaidFrom: null,
  ...rest,
});

describe("proratedAllowance", () => {
  const at = (iso: string) => new Date(iso);
  const noFree = (holdings: Holding[], now: string) => proratedAllowance(noFreePlanConfig, holdings, at(now));

  test.each([
    ["Fleet from the last day of a 31-day month", [["fleet", "2026-01-31T00:00:00Z"]], "2026-01-31T12:00:00Z", 64], // 2000 / 31 = 64.5
    ["from the 1st at 00:00 UTC", [["fleet", "2026-01-01T00:00:00Z"]], "2026-01-01T00:00:00Z", 2000],
    ["the month after a join on the last day", [["fleet", "2026-01-31T00:00:00Z"]], "2026-02-01T00:00:00Z", 2000],
    ["Pro to Fleet at half of the month", [["pro", "2025-06-01T00:00:00Z"], ["fleet", "2026-01-16T12:00:00Z"]], "2026-01-20T00:00:00Z", 1125],
    ["Fleet to Pro at half of the month", [["fleet", "2025-06-01T00:00:00Z"], ["pro", "2026-01-16T12:00:00Z"]], "2026-01-20T00:00:00Z", 1125],
    ["February of a leap year, from the 15th", [["fleet", "2028-02-15T00:00:00Z"]], "2028-02-20T00:00:00Z", 1034], // 15 of 29 days
    ["February of a common year, from the 15th", [["fleet", "2027-02-15T00:00:00Z"]], "2027-02-20T00:00:00Z", 1000], // 14 of 28
    ["a full leap February", [["pro", "2028-02-01T00:00:00Z"]], "2028-02-29T00:00:00Z", 250],
    ["ended at half of the month", [["fleet", "2025-06-01T00:00:00Z"], [null, "2026-01-16T12:00:00Z"]], "2026-01-20T00:00:00Z", 1000],
    ["a plan that is no longer in the config", [["retired", "2025-06-01T00:00:00Z"]], "2026-01-20T00:00:00Z", 0],
  ] as [string, [string | null, string][], string, number][])("%s", (_name, history, now, expected) => {
    expect(noFree([holding(history)], now)).toBe(expected);
  });

  test("rounds down once, at the end, so many changes lose at most one unit", () => {
    // Ten changes between two plans of the same size: 250 for the whole month.
    const config = { ...noFreePlanConfig, plans: { ...noFreePlanConfig.plans, other: { includedUnits: 250 } } };
    const history = Array.from({ length: 10 }, (_, i) => [i % 2 ? "other" : "pro", `2026-01-0${i || 1}T0${i}:07:13Z`] as [string, string]);
    history[0]![1] = "2026-01-01T00:00:00Z";
    expect(proratedAllowance(config, [holding(history)], at("2026-01-20T00:00:00Z"))).toBe(250);
  });

  test("a full month is exact for units far above 2^53 when multiplied by milliseconds", () => {
    const units = 987_654_321_123;
    const config = { ...noFreePlanConfig, plans: { ...noFreePlanConfig.plans, pro: { ...noFreePlanConfig.plans.pro, includedUnits: units } } };
    expect(proratedAllowance(config, [holding([["pro", "2025-01-01T00:00:00Z"]])], at("2026-01-20T00:00:00Z"))).toBe(units);
  });

  test("time without a subscription counts as the fallback plan", () => {
    const joined = [holding([["pro", "2026-01-16T12:00:00Z"]])];
    expect(proratedAllowance(testConfig, joined, at("2026-01-20T00:00:00Z"))).toBe(150); // 25 of free, 125 of pro
    expect(noFree(joined, "2026-01-20T00:00:00Z")).toBe(125);
    expect(proratedAllowance(testConfig, [], at("2026-01-20T00:00:00Z"))).toBe(50);
    expect(noFree([], "2026-01-20T00:00:00Z")).toBe(0);
  });

  test("a cancellation scheduled inside the month ends the plan there, because that is what was paid for", () => {
    const h = holding([["fleet", "2025-12-16T00:00:00Z"]], { cancelAt: at("2026-01-16T12:00:00Z") });
    expect(noFree([h], "2026-01-02T00:00:00Z")).toBe(1000);
    expect(noFree([{ ...h, cancelAt: at("2026-02-01T00:00:00Z") }], "2026-01-02T00:00:00Z")).toBe(2000);
  });

  test("two subscriptions at once count as the larger one, not as the sum", () => {
    const pro = holding([["pro", "2025-06-01T00:00:00Z"]]);
    const fleet = holding([["fleet", "2026-01-16T12:00:00Z"]]);
    expect(noFree([pro, fleet], "2026-01-20T00:00:00Z")).toBe(1125);
    expect(noFree([fleet, pro], "2026-01-20T00:00:00Z")).toBe(1125);
  });
});

describe("plan history", () => {
  let fake: FakeStripe;
  let ctx: BillingContext;
  let clock: Date;

  /** Sets Stripe's clock and the app's. */
  function setTime(iso: string) {
    clock = new Date(iso);
    fake.now = unix(iso);
  }

  beforeEach(async () => {
    fake = new FakeStripe();
    const { db } = await createTestDb();
    ctx = { db, stripe: fake.client(), config: noFreePlanConfig, now: () => clock };
    fake.addPrice({ id: "price_pro", lookupKey: "test_pro_monthly", unitAmount: 2900 });
    fake.addPrice({ id: "price_team", lookupKey: "test_team_monthly", unitAmount: 7900 });
    fake.addPrice({ id: "price_fleet", lookupKey: "test_fleet_monthly", unitAmount: 19900 });
    fake.addPrice({ id: "price_over", lookupKey: "test_credit_overage", usageType: "metered", unitAmount: 12 });
    fake.putCustomer("cus_1", { subject_id: "1" });
    await db.insert(billingCustomer).values({ subjectId: "1", stripeCustomerId: "cus_1", livemode: false });
  });

  function put(start: string, plan: string, overrides: Partial<SubscriptionSpec> = {}) {
    fake.putSubscription({
      id: "sub_1",
      customer: "cus_1",
      status: "active",
      priceIds: [`price_${plan}`, "price_over"],
      startDate: unix(start),
      ...overrides,
    });
  }
  /** A price change made outside the package, as in the Dashboard. */
  const dashboardChange = (plan: string, prorate = true) =>
    ctx.stripe.subscriptions.update("sub_1", {
      items: [{ id: "si_sub_1_0", price: `price_${plan}`, quantity: 1 }],
      proration_behavior: prorate ? "create_prorations" : "none",
    });
  const history = async (id = "sub_1") =>
    (await ctx.db.select().from(billingSubscription).where(eq(billingSubscription.stripeSubscriptionId, id)))[0]!.planHistory.map((s) => `${s.plan} ${s.from}`);
  const allowance = async () => (await getEntitlement(ctx, "1")).allowance;
  const event = (id: string, type = "customer.subscription.updated") =>
    ({ ...structuredClone(eventFixture), id, type, data: { object: { id: "sub_1", object: "subscription" } } }) as never;

  test("a subscription counts from its start date, however late it is first synced", async () => {
    put("2026-01-31T00:00:00Z", "fleet");
    setTime("2026-01-31T09:00:00Z");
    await syncSubscription(ctx, "sub_1");
    expect(await history()).toEqual(["fleet 2026-01-31T00:00:00.000Z"]);
    expect(await getEntitlement(ctx, "1")).toMatchObject({ plan: "fleet", includedUnits: 2000, allowance: 64 });
    expect(await getBillingStatus(ctx, "1")).toMatchObject({ includedUnits: 2000, allowance: 64 });
  });

  test("an incomplete subscription counts from its start once it is paid, and never if it is not", async () => {
    put("2026-01-16T12:00:00Z", "pro", { status: "incomplete" });
    setTime("2026-01-16T12:00:00Z");
    await syncSubscription(ctx, "sub_1");
    expect(await history()).toEqual([]);
    expect(await allowance()).toBe(0);
    setTime("2026-01-17T00:00:00Z");
    put("2026-01-16T12:00:00Z", "pro");
    await syncSubscription(ctx, "sub_1");
    expect(await allowance()).toBe(125);

    put("2026-01-16T12:00:00Z", "pro", { id: "sub_never", status: "canceled", periodStart: unix("2026-01-16T12:00:00Z"), endedAt: unix("2026-01-17T00:00:00Z"), latestInvoiceFinalizedAt: unix("2026-01-16T12:00:00Z") });
    await syncSubscription(ctx, "sub_never");
    expect(await history("sub_never")).toEqual(["null 2026-01-16T12:00:00.000Z"]);
    expect(await allowance()).toBe(125);
  });

  test("changePlan counts the new plan from the second Stripe prorates from", async () => {
    put("2025-06-01T00:00:00Z", "pro");
    setTime("2026-01-10T00:00:00Z");
    await syncSubscription(ctx, "sub_1");
    setTime("2026-01-16T12:00:00Z");
    clock = new Date("2026-01-16T12:00:09Z"); // the app's clock is ahead
    await changePlan(ctx, { subjectId: "1", plan: "fleet", unitsUsed: 0 });
    expect(await history()).toEqual(["pro 2025-06-01T00:00:00.000Z", "fleet 2026-01-16T12:00:00.000Z"]);
    expect(await allowance()).toBe(1125);
  });

  test("a change found days later by reconcile counts from its proration", async () => {
    put("2025-06-01T00:00:00Z", "fleet");
    setTime("2026-01-10T00:00:00Z");
    await syncSubscription(ctx, "sub_1");
    setTime("2026-01-16T12:00:00Z");
    await dashboardChange("pro");
    setTime("2026-01-19T00:00:00Z");
    await reconcile(ctx);
    expect(await history()).toEqual(["fleet 2025-06-01T00:00:00.000Z", "pro 2026-01-16T12:00:00.000Z"]);
    expect(await allowance()).toBe(1125);
  });

  test("changes missed one after the other are all recovered, also when no row was left", async () => {
    put("2025-06-01T00:00:00Z", "pro");
    setTime("2026-01-10T00:00:00Z");
    await syncSubscription(ctx, "sub_1");
    for (const [time, plan] of [["2026-01-11T00:00:00Z", "fleet"], ["2026-01-12T00:00:00Z", "team"]] as const) {
      setTime(time);
      await dashboardChange(plan);
    }
    setTime("2026-01-13T00:00:00Z");
    await syncSubscription(ctx, "sub_1");
    const expected = ["pro 2025-06-01T00:00:00.000Z", "fleet 2026-01-11T00:00:00.000Z", "team 2026-01-12T00:00:00.000Z"];
    expect(await history()).toEqual(expected);

    await ctx.db.delete(billingSubscription);
    await syncSubscription(ctx, "sub_1");
    expect(await history()).toEqual(expected);
  });

  test("a change without a proration, or whose prorations the key may not read, counts from when it is seen", async () => {
    put("2025-06-01T00:00:00Z", "pro");
    setTime("2026-01-10T00:00:00Z");
    await syncSubscription(ctx, "sub_1");
    await dashboardChange("team", false);
    setTime("2026-01-10T00:00:05Z");
    await syncSubscription(ctx, "sub_1");
    setTime("2026-01-12T00:00:00Z");
    await dashboardChange("fleet");
    setTime("2026-01-12T00:00:07Z");
    fake.failNext((r) => r.path === "/v1/invoiceitems", 403, 1, { error: { type: "invalid_request_error", message: "no permission" } });
    await syncSubscription(ctx, "sub_1");
    expect(await history()).toEqual(["pro 2025-06-01T00:00:00.000Z", "team 2026-01-10T00:00:05.000Z", "fleet 2026-01-12T00:00:07.000Z"]);
  });

  test.each([400, 403, 404])("a change that could not be dated because Stripe answered %i is dated right by the next sync", async (status) => {
    put("2025-06-01T00:00:00Z", "pro");
    setTime("2026-01-10T00:00:00Z");
    await syncSubscription(ctx, "sub_1");
    setTime("2026-01-11T00:00:00Z");
    await dashboardChange("fleet");
    setTime("2026-01-30T00:00:00Z");
    fake.failNext((r) => r.path === "/v1/invoiceitems", status, 1, { error: { type: "invalid_request_error", code: "resource_missing", message: "no" } });
    await syncSubscription(ctx, "sub_1");
    expect((await history()).at(-1)).toBe("fleet 2026-01-30T00:00:00.000Z");
    await syncSubscription(ctx, "sub_1");
    expect((await history()).at(-1)).toBe("fleet 2026-01-11T00:00:00.000Z");
  });

  test.each([
    ["pro", "fleet", 1830], // 250 for 3 days, 2000 for 28
    ["fleet", "pro", 419],
  ])("a change from %s to %s and back is found when both were missed", async (from, to, expected) => {
    put("2025-06-01T00:00:00Z", from);
    setTime("2026-01-01T12:00:00Z");
    await syncSubscription(ctx, "sub_1");
    setTime("2026-01-02T00:00:00Z");
    await dashboardChange(to);
    setTime("2026-01-30T00:00:00Z");
    await dashboardChange(from);
    setTime("2026-01-31T00:00:00Z");
    await syncSubscription(ctx, "sub_1");
    expect(await allowance()).toBe(expected);
  });

  test("a change made before the previous month is dated right when no sync saw it until now", async () => {
    put("2025-06-01T00:00:00Z", "pro");
    setTime("2025-11-01T00:00:00Z");
    await syncSubscription(ctx, "sub_1");
    setTime("2025-11-15T00:00:00Z");
    await dashboardChange("fleet");
    setTime("2026-01-20T00:00:00Z");
    await syncSubscription(ctx, "sub_1");
    expect(await allowance()).toBe(2000);
  });

  test("prorations of an add-on, and of the overage price, are not plan changes", async () => {
    put("2025-06-01T00:00:00Z", "fleet");
    const item = (id: string, date: string, amount: number, price: string) =>
      fake.invoiceItems.unshift({
        id,
        object: "invoiceitem",
        customer: "cus_1",
        date: unix(date),
        amount,
        proration: true,
        parent: { type: "subscription_details", subscription_details: { subscription: "sub_1" } },
        period: { start: unix(date), end: unix("2026-02-01T00:00:00Z") },
        pricing: { type: "price_details", price_details: { price, product: "prod" } },
      });
    fake.addPrice({ id: "price_addon", lookupKey: "addon" });
    item("ii_1", "2026-01-05T00:00:00Z", 500, "price_addon");
    item("ii_2", "2026-01-06T00:00:00Z", -400, "price_addon");
    item("ii_3", "2026-01-07T00:00:00Z", 300, "price_over");
    setTime("2026-01-20T00:00:00Z");
    await syncSubscription(ctx, "sub_1");
    expect(await history()).toEqual(["fleet 2025-06-01T00:00:00.000Z"]);
  });

  test("a plan that was missing from the config, or whose key was renamed, keeps its time", async () => {
    put("2025-06-01T00:00:00Z", "fleet");
    setTime("2026-01-10T00:00:00Z");
    await syncSubscription(ctx, "sub_1");
    const config = ctx.config;
    const { fleet, ...others } = config.plans;
    for (const plans of [others, { ...others, max: fleet! }]) {
      ctx = { ...ctx, config: { ...config, plans } };
      setTime("2026-01-20T00:00:00Z");
      await syncSubscription(ctx, "sub_1");
    }
    expect(await getEntitlement(ctx, "1")).toMatchObject({ plan: "max", allowance: 2000 });
  });

  test("when Stripe cannot answer, nothing is stored and the next sync gets the right time", async () => {
    put("2025-06-01T00:00:00Z", "pro");
    setTime("2026-01-10T00:00:00Z");
    await syncSubscription(ctx, "sub_1");
    setTime("2026-01-12T00:00:00Z");
    await dashboardChange("fleet");
    fake.failNext((r) => r.path === "/v1/invoiceitems", 500);
    await expect(syncSubscription(ctx, "sub_1")).rejects.toThrow();
    expect(await history()).toEqual(["pro 2025-06-01T00:00:00.000Z"]);
    setTime("2026-01-13T00:00:00Z");
    await syncSubscription(ctx, "sub_1");
    expect((await history()).at(-1)).toBe("fleet 2026-01-12T00:00:00.000Z");
  });

  test("events delivered twice and out of order leave one entry per change", async () => {
    put("2025-06-01T00:00:00Z", "pro");
    setTime("2026-01-10T00:00:00Z");
    await processEvent(ctx, event("evt_created", "customer.subscription.created"));
    setTime("2026-01-16T12:00:00Z");
    await dashboardChange("fleet");
    setTime("2026-01-17T00:00:00Z");
    for (const id of ["evt_2", "evt_2", "evt_1", "evt_created", "evt_1"]) await processEvent(ctx, event(id));
    await syncSubscription(ctx, "sub_1");
    expect(await history()).toEqual(["pro 2025-06-01T00:00:00.000Z", "fleet 2026-01-16T12:00:00.000Z"]);
  });

  test("two concurrent syncs of a change leave one entry", async () => {
    put("2025-06-01T00:00:00Z", "pro");
    setTime("2026-01-10T00:00:00Z");
    await syncSubscription(ctx, "sub_1");
    setTime("2026-01-16T12:00:00Z");
    await dashboardChange("fleet");
    await Promise.all([syncSubscription(ctx, "sub_1"), syncSubscription(ctx, "sub_1")]);
    expect(await history()).toHaveLength(2);
  });

  test("cancel and subscribe again in one month: both stretches count, the gap does not, in any order of delivery", async () => {
    const day = 86_400;
    const start = unix("2026-01-01T00:00:00Z");
    setTime("2026-01-28T00:00:00Z");
    // Fleet for days 1 to 10, nothing for 10 days, Pro for the last 11.
    put("2026-01-21T00:00:00Z", "pro", { id: "sub_new" });
    await syncSubscription(ctx, "sub_new");
    put("2025-06-01T00:00:00Z", "fleet", { status: "canceled", endedAt: start + 10 * day, latestInvoiceFinalizedAt: start, latestInvoiceStatus: "paid" });
    await syncSubscription(ctx, "sub_1");
    expect(await allowance()).toBe(Math.floor((2000 * 10 + 250 * 11) / 31));
    expect(await getEntitlement(ctx, "1")).toMatchObject({ plan: "pro", paid: true });
  });

  test("a plan change on the customer's earlier subscription is not taken for one on the new subscription", async () => {
    put("2025-06-01T00:00:00Z", "pro");
    setTime("2026-01-05T00:00:00Z");
    await dashboardChange("fleet");
    put("2026-01-03T00:00:00Z", "pro", { id: "sub_new" });
    setTime("2026-01-06T00:00:00Z");
    await syncSubscription(ctx, "sub_new");
    expect(await history("sub_new")).toEqual(["pro 2026-01-03T00:00:00.000Z"]);
  });

  test("a cancellation that takes effect at once stops the count at ended_at, and a repeated sync changes nothing", async () => {
    put("2025-06-01T00:00:00Z", "fleet");
    setTime("2026-01-10T00:00:00Z");
    await syncSubscription(ctx, "sub_1");
    put("2025-06-01T00:00:00Z", "fleet", { status: "canceled", endedAt: unix("2026-01-16T12:00:00Z") });
    setTime("2026-01-18T00:00:00Z");
    await syncSubscription(ctx, "sub_1");
    await syncSubscription(ctx, "sub_1");
    expect(await history()).toEqual(["fleet 2025-06-01T00:00:00.000Z", "null 2026-01-16T12:00:00.000Z"]);
    expect(await getEntitlement(ctx, "1")).toMatchObject({ plan: null, includedUnits: 0, allowance: 1000 });
  });

  test("an unpaid renewal counts during the grace period and not after it, and counts again once paid", async () => {
    put("2025-06-01T00:00:00Z", "fleet", { status: "past_due", openInvoicesFinalizedAt: [unix("2026-01-01T01:00:00Z")] });
    setTime("2026-01-03T00:00:00Z");
    await syncSubscription(ctx, "sub_1");
    expect(await getEntitlement(ctx, "1")).toMatchObject({ paid: true, allowance: 2000 });
    setTime("2026-01-09T00:00:00Z");
    expect(await getEntitlement(ctx, "1")).toMatchObject({ plan: null, allowance: 0 });
    put("2025-06-01T00:00:00Z", "fleet", { status: "unpaid" });
    await syncSubscription(ctx, "sub_1");
    expect(await allowance()).toBe(0);
    put("2025-06-01T00:00:00Z", "fleet");
    setTime("2026-01-20T00:00:00Z");
    await syncSubscription(ctx, "sub_1");
    expect(await allowance()).toBe(2000);
  });

  test("an unpaid renewal does not count after Stripe cancels the subscription for it, unless it is paid then", async () => {
    const renewal = { openInvoicesFinalizedAt: [unix("2026-02-01T01:00:00Z")], latestInvoiceFinalizedAt: unix("2026-02-01T01:00:00Z") };
    const february = { periodStart: unix("2026-02-01T00:00:00Z"), periodEnd: unix("2026-03-01T00:00:00Z") };
    put("2025-06-01T00:00:00Z", "fleet", { status: "past_due", ...february, ...renewal });
    setTime("2026-02-10T00:00:00Z");
    await syncSubscription(ctx, "sub_1");
    expect(await allowance()).toBe(0);

    const canceled = { status: "canceled", endedAt: unix("2026-02-20T00:00:00Z"), ...february } as const;
    put("2025-06-01T00:00:00Z", "fleet", { ...canceled, ...renewal });
    setTime("2026-02-21T00:00:00Z");
    await syncSubscription(ctx, "sub_1");
    expect(await allowance()).toBe(0);
    put("2026-02-21T00:00:00Z", "pro", { id: "sub_new" });
    await syncSubscription(ctx, "sub_new");
    expect(await allowance()).toBe(71); // 8 of 28 days of Pro

    put("2025-06-01T00:00:00Z", "fleet", { ...canceled, latestInvoiceFinalizedAt: unix("2026-02-01T01:00:00Z"), latestInvoiceStatus: "paid" });
    await syncSubscription(ctx, "sub_1");
    expect(await history()).toEqual(["fleet 2025-06-01T00:00:00.000Z", "null 2026-02-20T00:00:00.000Z"]);
    expect(await allowance()).toBe(Math.floor((2000 * 19 + 250 * 8) / 28));
  });

  test("a newer invoice for something else does not make the unpaid renewal count", async () => {
    put("2025-06-01T00:00:00Z", "fleet", {
      status: "canceled",
      periodStart: unix("2026-02-01T00:00:00Z"),
      endedAt: unix("2026-02-20T00:00:00Z"),
      openInvoicesFinalizedAt: [unix("2026-02-01T01:00:00Z")],
      latestInvoiceFinalizedAt: unix("2026-02-10T00:00:00Z"),
      latestInvoiceStatus: "paid",
      latestInvoiceReason: "subscription_update",
    });
    setTime("2026-02-21T00:00:00Z");
    await syncSubscription(ctx, "sub_1");
    expect(await allowance()).toBe(0);
  });

  test("a paid subscription that is paused stops then, also when it had a trial long ago", async () => {
    const trialEnd = unix("2025-06-11T00:00:00Z");
    put("2025-06-01T00:00:00Z", "fleet", { trialEnd });
    setTime("2026-01-10T00:00:00Z");
    await syncSubscription(ctx, "sub_1");
    put("2025-06-01T00:00:00Z", "fleet", { trialEnd, status: "paused", pausedAt: unix("2026-01-16T12:00:00Z") });
    setTime("2026-01-17T00:00:00Z");
    await syncSubscription(ctx, "sub_1");
    expect(await allowance()).toBe(1000);
  });

  test("syncing a canceled subscription again does not count the time it was paused before", async () => {
    const trialEnd = unix("2026-01-02T00:00:00Z");
    put("2026-01-01T00:00:00Z", "fleet", { status: "paused", trialEnd, pausedAt: trialEnd });
    setTime("2026-01-03T00:00:00Z");
    await syncSubscription(ctx, "sub_1");
    put("2026-01-01T00:00:00Z", "fleet", { status: "canceled", trialEnd, endedAt: unix("2026-01-25T00:00:00Z") });
    setTime("2026-01-26T00:00:00Z");
    for (let i = 0; i < 3; i++) await syncSubscription(ctx, "sub_1");
    expect(await allowance()).toBe(64);
  });

  test("a charge that starts in the future does not undo a plan change made after it", async () => {
    put("2025-06-01T00:00:00Z", "fleet");
    // Removing a cancellation set for the 20th charges Fleet from the 20th on.
    fake.invoiceItems.unshift({
      id: "ii_future",
      object: "invoiceitem",
      customer: "cus_1",
      date: unix("2026-01-10T00:00:00Z"),
      amount: 7000,
      proration: true,
      parent: { type: "subscription_details", subscription_details: { subscription: "sub_1" } },
      period: { start: unix("2026-01-20T00:00:00Z"), end: unix("2026-02-01T00:00:00Z") },
      pricing: { type: "price_details", price_details: { price: "price_fleet", product: "prod" } },
    });
    setTime("2026-01-10T00:00:01Z");
    await syncSubscription(ctx, "sub_1");
    setTime("2026-01-12T00:00:00Z");
    await dashboardChange("pro");
    for (const time of ["2026-01-12T00:00:05Z", "2026-01-25T00:00:00Z"]) {
      setTime(time);
      await syncSubscription(ctx, "sub_1");
      expect(await history()).toEqual(["fleet 2025-06-01T00:00:00.000Z", "pro 2026-01-12T00:00:00.000Z"]);
    }
  });

  test("a change whose proration rounds to nothing is still dated by it", async () => {
    put("2025-06-01T00:00:00Z", "fleet");
    setTime("2026-01-10T00:00:00Z");
    await syncSubscription(ctx, "sub_1");
    setTime("2026-01-31T23:59:00Z");
    await dashboardChange("pro");
    expect(fake.invoiceItems.map((i) => Number(i.amount))).toEqual([0, -0]);
    setTime("2026-02-02T00:00:00Z");
    await syncSubscription(ctx, "sub_1");
    expect(await allowance()).toBe(250);
  });

  test("an invoice made by the cancellation itself does not make the period unpaid", async () => {
    setTime("2026-01-20T00:00:00Z");
    put("2025-06-01T00:00:00Z", "fleet", {
      status: "canceled",
      endedAt: unix("2026-01-16T12:00:00Z"),
      latestInvoiceFinalizedAt: unix("2026-01-16T12:00:00Z"),
    });
    await syncSubscription(ctx, "sub_1");
    expect(await allowance()).toBe(1000);
  });

  test("an unpaid period takes nothing from the paid one before it in the same month", async () => {
    // Renews on the 16th at noon, for an app that does not anchor to the 1st.
    put("2025-06-16T12:00:00Z", "fleet", { status: "unpaid", periodStart: unix("2026-01-16T12:00:00Z"), periodEnd: unix("2026-02-16T12:00:00Z") });
    setTime("2026-01-25T00:00:00Z");
    await syncSubscription(ctx, "sub_1");
    expect(await allowance()).toBe(1000);
  });

  test("a trial that pauses stops at its end, and counts again when it resumes", async () => {
    put("2026-01-01T00:00:00Z", "pro", { status: "trialing", trialEnd: unix("2026-01-11T00:00:00Z") });
    setTime("2026-01-02T00:00:00Z");
    await syncSubscription(ctx, "sub_1");
    put("2026-01-01T00:00:00Z", "pro", { status: "paused", trialEnd: unix("2026-01-11T00:00:00Z") });
    setTime("2026-01-12T00:00:00Z");
    await syncSubscription(ctx, "sub_1");
    put("2026-01-01T00:00:00Z", "pro");
    setTime("2026-01-21T00:00:00Z");
    await syncSubscription(ctx, "sub_1");
    expect(await history()).toEqual(["pro 2026-01-01T00:00:00.000Z", "null 2026-01-11T00:00:00.000Z", "pro 2026-01-21T00:00:00.000Z"]);
  });

  test("entries that ended before the previous month are dropped", async () => {
    put("2025-06-01T00:00:00Z", "pro");
    setTime("2025-10-05T00:00:00Z");
    await syncSubscription(ctx, "sub_1");
    for (const [time, plan] of [["2025-10-06T00:00:00Z", "team"], ["2025-12-05T00:00:00Z", "fleet"]] as const) {
      setTime(time);
      await dashboardChange(plan);
      await syncSubscription(ctx, "sub_1");
    }
    setTime("2026-01-05T00:00:00Z");
    await syncSubscription(ctx, "sub_1");
    expect(await history()).toEqual(["team 2025-10-06T00:00:00.000Z", "fleet 2025-12-05T00:00:00.000Z"]);
  });

  describe('allowance: "full"', () => {
    test("gives the whole included units of the current plan, whenever it started", async () => {
      ctx = { ...ctx, config: { ...noFreePlanConfig, allowance: "full" } };
      put("2026-01-31T00:00:00Z", "fleet");
      setTime("2026-01-31T09:00:00Z");
      await syncSubscription(ctx, "sub_1");
      expect(await getEntitlement(ctx, "1")).toMatchObject({ includedUnits: 2000, allowance: 2000 });
      put("2026-01-31T00:00:00Z", "fleet", { status: "canceled", endedAt: unix("2026-01-31T10:00:00Z") });
      await syncSubscription(ctx, "sub_1");
      expect(await allowance()).toBe(0);
    });

    test("a downgrade is measured against the smaller plan's included units", async () => {
      ctx = { ...ctx, config: { ...noFreePlanConfig, allowance: "full" } };
      put("2025-06-01T00:00:00Z", "team");
      setTime("2026-01-16T12:00:00Z");
      await syncSubscription(ctx, "sub_1");
      await expect(changePlan(ctx, { subjectId: "1", plan: "pro", unitsUsed: 251 })).rejects.toMatchObject({ reason: "allowance_used" });
      expect(await previewPlanChange(ctx, { subjectId: "1", plan: "pro", unitsUsed: 250 })).toMatchObject({ allowance: 250 });
    });
  });

  describe("a downgrade after use", () => {
    beforeEach(async () => {
      put("2025-06-01T00:00:00Z", "fleet");
      setTime("2026-01-10T00:00:00Z");
      await syncSubscription(ctx, "sub_1");
      setTime("2026-01-16T12:00:00Z");
      fake.requests.length = 0;
    });
    const posts = () => fake.requests.filter((r) => r.method === "POST");

    test("is refused once more was used than the allowance would then be, and changes nothing", async () => {
      const input = { subjectId: "1", plan: "pro", unitsUsed: 1126 };
      for (const call of [changePlan, previewPlanChange]) {
        const err = await call(ctx, input).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(PlanChangeError);
        expect(err).toMatchObject({ reason: "allowance_used" });
      }
      expect(posts()).toHaveLength(0);
    });

    test("is made up to that allowance, which is then what the subject has", async () => {
      expect(await previewPlanChange(ctx, { subjectId: "1", plan: "pro", unitsUsed: 1125 })).toMatchObject({ allowance: 1125 });
      await changePlan(ctx, { subjectId: "1", plan: "pro", unitsUsed: 1125 });
      expect(await allowance()).toBe(1125);
    });

    test("is measured from the subscription's start when no row is stored yet", async () => {
      await ctx.db.delete(billingSubscription);
      expect(await previewPlanChange(ctx, { subjectId: "1", plan: "pro", unitsUsed: 0 })).toMatchObject({ allowance: 1125 });
    });

    test("counts what another subscription of the subject gave this month", async () => {
      // Fleet for the first half of the month ended; the present Team subscription started after it.
      put("2025-06-01T00:00:00Z", "fleet", { status: "canceled", endedAt: unix("2026-01-16T12:00:00Z") });
      await syncSubscription(ctx, "sub_1");
      put("2026-01-16T12:00:00Z", "team", { id: "sub_2" });
      expect(await previewPlanChange(ctx, { subjectId: "1", plan: "pro", unitsUsed: 1125 })).toMatchObject({ allowance: 1125 });
      await expect(previewPlanChange(ctx, { subjectId: "1", plan: "pro", unitsUsed: 1126 })).rejects.toMatchObject({ reason: "allowance_used" });
    });

    test("with a stored row, metadata that names another subject is refused too, in both modes", async () => {
      put("2025-06-01T00:00:00Z", "fleet", { metadata: { subject_id: "someone_else" } });
      for (const mode of ["prorated", "full"] as const) {
        const call = changePlan({ ...ctx, config: { ...ctx.config, allowance: mode } }, { subjectId: "1", plan: "pro", unitsUsed: 0 });
        await expect(call).rejects.toMatchObject({ reason: "unsupported_subscription" });
      }
      expect(posts()).toHaveLength(0);
    });

    test("is refused when the stored row still says the plan was unpaid", async () => {
      put("2025-06-01T00:00:00Z", "fleet", { status: "past_due", openInvoicesFinalizedAt: [unix("2026-01-01T01:00:00Z")] });
      await syncSubscription(ctx, "sub_1");
      put("2025-06-01T00:00:00Z", "fleet");
      expect(await allowance()).toBe(0);
      await expect(changePlan(ctx, { subjectId: "1", plan: "pro", unitsUsed: 2000 })).rejects.toMatchObject({ reason: "allowance_used" });
    });

    test("is refused when the stored row still names the smaller plan", async () => {
      put("2025-06-01T00:00:00Z", "pro");
      setTime("2025-12-31T00:00:00Z");
      await syncSubscription(ctx, "sub_1");
      setTime("2026-01-01T00:00:00Z");
      await dashboardChange("fleet");
      setTime("2026-01-16T12:00:00Z");
      await expect(changePlan(ctx, { subjectId: "1", plan: "pro", unitsUsed: 2000 })).rejects.toMatchObject({ reason: "allowance_used" });
    });

    test("a subscription whose metadata names another subject is refused, since its history is not stored", async () => {
      await ctx.db.delete(billingSubscription);
      put("2025-06-01T00:00:00Z", "fleet", { metadata: { subject_id: "someone_else" } });
      await expect(changePlan(ctx, { subjectId: "1", plan: "pro", unitsUsed: 0 })).rejects.toMatchObject({ reason: "unsupported_subscription" });
      expect(posts()).toHaveLength(0);
    });

    test("an upgrade is never refused for use", async () => {
      await changePlan(ctx, { subjectId: "1", plan: "pro", unitsUsed: 0 });
      expect(await changePlan(ctx, { subjectId: "1", plan: "fleet", unitsUsed: 5000 })).toMatchObject({ toPlan: "fleet" });
    });

    test.each([-1, 1.5, Number.NaN, undefined])("unitsUsed %p is an error", async (unitsUsed) => {
      await expect(changePlan(ctx, { subjectId: "1", plan: "pro", unitsUsed: unitsUsed as number })).rejects.toThrow(/unitsUsed/);
      expect(posts()).toHaveLength(0);
    });
  });
});

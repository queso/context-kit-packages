import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import {
  createCheckoutSession,
  completeCheckout,
  nextMonthStartUtc,
  AlreadySubscribedError,
  UnpaidInvoiceError,
} from "../checkout";
import { UnknownPlanError } from "../config";
import { billingCustomer, billingSubscription } from "../schema/postgres";
import { createTestDb } from "./helpers/db";
import { FakeStripe } from "../testing/fake-stripe";
import { testConfig } from "../testing/config";
import type { BillingContext } from "../types";

const NOW = new Date("2026-01-20T15:30:00Z");
let fake: FakeStripe;
let ctx: BillingContext;
let close: () => Promise<void>;

beforeEach(async () => {
  fake = new FakeStripe();
  const t = await createTestDb();
  close = t.close;
  ctx = { db: t.db, stripe: fake.client(), config: testConfig, now: () => NOW };
  fake.addPrice({ id: "price_pro", lookupKey: "test_pro_monthly" });
  fake.addPrice({ id: "price_team", lookupKey: "test_team_monthly" });
  fake.addPrice({ id: "price_over", lookupKey: "test_credit_overage", usageType: "metered", unitAmount: 12 });
});
afterEach(() => close());

const checkoutCreates = () =>
  fake.requests.filter((r) => r.method === "POST" && r.path === "/v1/checkout/sessions");

describe("nextMonthStartUtc", () => {
  test.each([
    ["2026-01-20T15:30:00Z", "2026-02-01T00:00:00.000Z"],
    ["2026-12-31T23:59:59Z", "2027-01-01T00:00:00.000Z"],
    ["2026-03-01T00:00:00Z", "2026-04-01T00:00:00.000Z"],
  ])("%s -> %s", (now, expected) => {
    expect(nextMonthStartUtc(new Date(now)).toISOString()).toBe(expected);
  });
});

describe("createCheckoutSession", () => {
  const input = {
    subjectId: "100",
    plan: "pro",
    successUrl: "https://app.test/billing/success?session_id={CHECKOUT_SESSION_ID}",
    cancelUrl: "https://app.test/billing",
  };

  test("creates a hosted subscription Checkout with the plan price and the metered overage price", async () => {
    const session = await createCheckoutSession(ctx, input);

    expect(session.url).toMatch(/^https:\/\/checkout\.stripe\.com\//);
    const [req] = checkoutCreates();
    const customer = (await ctx.db.select().from(billingCustomer))[0]!.stripeCustomerId;
    expect(req?.params).toMatchObject({
      mode: "subscription",
      customer,
      client_reference_id: "100",
      success_url: input.successUrl,
      cancel_url: input.cancelUrl,
      line_items: [{ price: "price_pro", quantity: "1" }, { price: "price_over" }],
      subscription_data: {
        metadata: { subject_id: "100" },
        billing_cycle_anchor_config: { day_of_month: "1", hour: "0", minute: "0", second: "0" },
      },
    });
    // Stripe: "Quantity should not be defined when recurring.usage_type=metered."
    expect((req?.params.line_items as Record<string, unknown>[])[1]).not.toHaveProperty("quantity");
    expect(req?.params).not.toHaveProperty("ui_mode");
    expect(req?.params).not.toHaveProperty("automatic_tax");
  });

  test.each(["2026-01-20T15:30:00Z", "2026-01-31T12:00:00Z", "2026-01-31T23:45:00Z"])(
    "at %s Stripe computes the anchor: a config is sent, never a timestamp or expires_at",
    async (now) => {
      ctx = { ...ctx, now: () => new Date(now) };
      await createCheckoutSession(ctx, input);
      const params = checkoutCreates()[0]?.params as Record<string, Record<string, unknown>>;
      expect(params.subscription_data?.billing_cycle_anchor_config).toEqual({
        day_of_month: "1",
        hour: "0",
        minute: "0",
        second: "0",
      });
      expect(params.subscription_data).not.toHaveProperty("billing_cycle_anchor");
      expect(params).not.toHaveProperty("expires_at");
    }
  );

  test("can leave the billing anchor to Stripe", async () => {
    await createCheckoutSession(ctx, { ...input, anchorToMonthStart: false });
    const params = checkoutCreates()[0]?.params as Record<string, Record<string, unknown>>;
    expect(params.subscription_data).not.toHaveProperty("billing_cycle_anchor");
    expect(params.subscription_data).not.toHaveProperty("billing_cycle_anchor_config");
    expect(params).not.toHaveProperty("expires_at");
  });

  test("expires the subject's earlier open session when a new one is created", async () => {
    const first = await createCheckoutSession(ctx, input);
    const second = await createCheckoutSession(ctx, input);
    expect(fake.checkoutSessions.get(first.id)?.status).toBe("expired");
    expect(fake.checkoutSessions.get(second.id)?.status).toBe("open");
  });

  test("refuses a second Checkout when Stripe has a live subscription that is not synced locally", async () => {
    const first = await createCheckoutSession(ctx, input);
    const customer = (await ctx.db.select().from(billingCustomer))[0]!.stripeCustomerId;
    fake.putSubscription({ id: "sub_paid", customer, status: "active", priceIds: ["price_pro", "price_over"], metadata: { subject_id: "100" } });
    fake.completeCheckoutSession(first.id, "sub_paid");

    await expect(createCheckoutSession(ctx, input)).rejects.toBeInstanceOf(AlreadySubscribedError);
    expect(checkoutCreates()).toHaveLength(1);
  });

  test("ignores a canceled subscription at Stripe", async () => {
    const first = await createCheckoutSession(ctx, input);
    const customer = (await ctx.db.select().from(billingCustomer))[0]!.stripeCustomerId;
    fake.putSubscription({ id: "sub_old", customer, status: "canceled", priceIds: ["price_pro", "price_over"] });
    await expect(createCheckoutSession(ctx, input)).resolves.toHaveProperty("url");
    expect(fake.checkoutSessions.get(first.id)?.status).toBe("expired");
  });

  test("keeps the earlier open session when creating the new one fails", async () => {
    const first = await createCheckoutSession(ctx, input);
    fake.failNext((r) => r.method === "POST" && r.path === "/v1/checkout/sessions");
    await expect(createCheckoutSession(ctx, input)).rejects.toThrow();
    expect(fake.checkoutSessions.get(first.id)?.status).toBe("open");
  });

  test("expires every open session, asking Stripe for open ones only", async () => {
    const first = await createCheckoutSession(ctx, input);
    const customer = (await ctx.db.select().from(billingCustomer))[0]!.stripeCustomerId;
    const extra = ["cs_extra_1", "cs_extra_2"];
    for (const id of extra) fake.checkoutSessions.set(id, { ...fake.checkoutSessions.get(first.id)!, id, status: "open" });
    const next = await createCheckoutSession(ctx, input);

    const lists = fake.requests.filter((r) => r.method === "GET" && r.path === "/v1/checkout/sessions");
    expect(lists.at(-1)?.params).toMatchObject({ customer, status: "open" });
    for (const id of [first.id, ...extra]) expect(fake.checkoutSessions.get(id)?.status).toBe("expired");
    expect(fake.checkoutSessions.get(next.id)?.status).toBe("open");
  });

  test("does not touch another customer's open session", async () => {
    const other = await createCheckoutSession(ctx, { ...input, subjectId: "200" });
    const mine = await createCheckoutSession(ctx, input);
    expect(fake.checkoutSessions.get(other.id)?.status).toBe("open");
    expect(fake.checkoutSessions.get(mine.id)?.status).toBe("open");
  });

  test("two concurrent calls for one subject leave exactly one open session", async () => {
    await Promise.all([createCheckoutSession(ctx, input), createCheckoutSession(ctx, input)]);
    const open = [...fake.checkoutSessions.values()].filter((cs) => cs.status === "open");
    expect(fake.checkoutSessions.size).toBe(2);
    expect(open).toHaveLength(1);
  });

  test("turns on Stripe Tax collection only when the config asks for it", async () => {
    ctx = { ...ctx, config: { ...testConfig, automaticTax: true } };
    await createCheckoutSession(ctx, input);
    expect(checkoutCreates()[0]?.params).toMatchObject({
      automatic_tax: { enabled: "true" },
      billing_address_collection: "auto",
      customer_update: { address: "auto", name: "auto" },
      tax_id_collection: { enabled: "true" },
    });
  });

  test("fails loudly when a lookup key matches two active prices", async () => {
    fake.addPrice({ id: "price_pro_2", lookupKey: "test_pro_monthly" });
    await expect(createCheckoutSession(ctx, input)).rejects.toThrow(/test_pro_monthly/);
    expect(checkoutCreates()).toHaveLength(0);
  });

  test("never starts a Stripe trial, so the first charge is made at Checkout", async () => {
    await createCheckoutSession(ctx, input);
    const params = checkoutCreates()[0]?.params as Record<string, Record<string, unknown>>;
    expect(Object.keys(params.subscription_data!).sort()).toEqual(["billing_cycle_anchor_config", "metadata"]);
    expect(params).not.toHaveProperty("payment_method_collection");
  });

  test("refuses the fallback plan, which has no price", async () => {
    await expect(createCheckoutSession(ctx, { ...input, plan: "free" })).rejects.toBeInstanceOf(UnknownPlanError);
    expect(checkoutCreates()).toHaveLength(0);
  });

  test("refuses a plan that is not in the config", async () => {
    await expect(createCheckoutSession(ctx, { ...input, plan: "enterprise" })).rejects.toThrow(/enterprise/);
  });

  test("fails clearly when a price lookup key is missing in Stripe", async () => {
    fake.prices.delete("price_over");
    await expect(createCheckoutSession(ctx, input)).rejects.toThrow(/test_credit_overage/);
    expect(checkoutCreates()).toHaveLength(0);
  });

  test.each(["active", "trialing", "past_due"])(
    "refuses a second subscription while one is %s",
    async (status) => {
      await ctx.db.insert(billingSubscription).values({
        planHistory: [],
        stripeSubscriptionId: "sub_1",
        subjectId: "100",
        stripeCustomerId: "cus_1",
        status,
        planKey: "pro",
        livemode: false,
        syncedAt: NOW,
      });
      await expect(createCheckoutSession(ctx, { ...input, plan: "team" })).rejects.toBeInstanceOf(
        AlreadySubscribedError
      );
      expect(checkoutCreates()).toHaveLength(0);
    }
  );

  test("allows a new checkout after the old subscription was canceled", async () => {
    await ctx.db.insert(billingSubscription).values({
      planHistory: [],
      stripeSubscriptionId: "sub_1",
      subjectId: "100",
      stripeCustomerId: "cus_1",
      status: "canceled",
      planKey: "pro",
      livemode: false,
      syncedAt: NOW,
    });
    await expect(createCheckoutSession(ctx, input)).resolves.toHaveProperty("url");
  });
});

describe("createCheckoutSession: a second subscription or an unpaid invoice", () => {
  const input = { subjectId: "100", plan: "pro", successUrl: "https://app.test/s", cancelUrl: "https://app.test/c" };
  const customerId = async () => (await ctx.db.select().from(billingCustomer))[0]!.stripeCustomerId;

  test.each(["before the new session is created", "between listing the old session and expiring it"])(
    "an older session completed %s leaves no second payable session",
    async (when) => {
      const first = await createCheckoutSession(ctx, input);
      const customer = await customerId();
      const listing = when.startsWith("between");
      fake.afterHandling = async (r) => {
        const now = listing ? r.method === "GET" && r.path === "/v1/checkout/sessions" : r.method === "GET" && r.path === "/v1/subscriptions";
        if (!now) return;
        fake.afterHandling = undefined;
        fake.putSubscription({ id: "sub_first", customer, status: "active", priceIds: ["price_pro", "price_over"] });
        fake.completeCheckoutSession(first.id, "sub_first");
      };

      await expect(createCheckoutSession(ctx, input)).rejects.toBeInstanceOf(AlreadySubscribedError);

      expect([...fake.checkoutSessions.values()].map((s) => s.status)).toEqual(["complete", "expired"]);
    }
  );

  test("a customer with an unpaid invoice is sent to pay it instead of starting over", async () => {
    await createCheckoutSession(ctx, input);
    const customer = await customerId();
    fake.putSubscription({ id: "sub_old", customer, status: "canceled", priceIds: ["price_pro"], openInvoicesFinalizedAt: [1_767_225_600] });
    const [invoice] = fake.invoices.values();
    Object.assign(invoice!, { amount_remaining: 4100, currency: "usd", hosted_invoice_url: "https://invoice.stripe.com/i/old" });
    const before = checkoutCreates().length;

    const error = await createCheckoutSession(ctx, input).catch((e) => e);

    expect(error).toBeInstanceOf(UnpaidInvoiceError);
    expect(error).toMatchObject({ subjectId: "100", invoiceId: "in_sub_old_open0", amountDue: 4100, currency: "usd", url: "https://invoice.stripe.com/i/old" });
    expect(checkoutCreates()).toHaveLength(before);

    // Nothing left to pay, or another customer's invoice, does not stop a Checkout.
    Object.assign(invoice!, { amount_remaining: 0 });
    fake.invoices.set("in_other", { ...invoice!, id: "in_other", customer: "cus_other", amount_remaining: 500 });
    fake.invoices.set("in_manual", { ...invoice!, id: "in_manual", parent: null, amount_remaining: 500 });
    expect((await createCheckoutSession(ctx, input)).url).toStartWith("https://checkout.stripe.com/");
  });

  test("a Checkout that fails keeps the customer mapping, so a retry days later does not make a second customer", async () => {
    fake.failNext((r) => r.method === "POST" && r.path === "/v1/checkout/sessions", 500);
    await expect(createCheckoutSession(ctx, input)).rejects.toBeDefined();
    expect(await ctx.db.select().from(billingCustomer)).toHaveLength(1);
  });

  test("the session names its subject in metadata, which a Payment Link URL cannot set", async () => {
    await createCheckoutSession(ctx, input);
    expect(checkoutCreates()[0]?.params.metadata).toEqual({ subject_id: "100", context_kit_billing: "test" });
  });
});

describe("completeCheckout", () => {
  test("syncs the subscription from the success page, before or without the webhook", async () => {
    const session = await createCheckoutSession(ctx, {
      subjectId: "100",
      plan: "pro",
      successUrl: "https://app.test/ok",
      cancelUrl: "https://app.test/no",
    });
    const customer = (await ctx.db.select().from(billingCustomer))[0]!.stripeCustomerId;
    fake.putSubscription({ id: "sub_new", customer, status: "active", priceIds: ["price_pro", "price_over"], metadata: { subject_id: "100" } });
    fake.completeCheckoutSession(session.id, "sub_new");

    const result = await completeCheckout(ctx, session.id, { subjectId: "100" });

    expect(result).toMatchObject({ outcome: "synced", subjectId: "100", subscriptionId: "sub_new" });
    expect((await ctx.db.select().from(billingSubscription))[0]?.planKey).toBe("pro");
  });

  test("does nothing for a session that is still open", async () => {
    const session = await createCheckoutSession(ctx, {
      subjectId: "100",
      plan: "pro",
      successUrl: "https://app.test/ok",
      cancelUrl: "https://app.test/no",
    });
    expect(await completeCheckout(ctx, session.id, { subjectId: "100" })).toBeNull();
    expect(await ctx.db.select().from(billingSubscription)).toHaveLength(0);
  });

  test("refuses a session that belongs to another subject", async () => {
    const session = await createCheckoutSession(ctx, {
      subjectId: "100",
      plan: "pro",
      successUrl: "https://app.test/ok",
      cancelUrl: "https://app.test/no",
    });
    await expect(completeCheckout(ctx, session.id, { subjectId: "999" })).rejects.toThrow(/another subject/);
  });
});

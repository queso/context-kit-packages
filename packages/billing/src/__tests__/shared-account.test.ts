import { beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { bootstrapCatalog, type Catalog } from "../bootstrap";
import { completeCheckout, createCheckoutSession } from "../checkout";
import { validateConfig } from "../config";
import { ensureCustomer, getCustomerId } from "../customers";
import { getEntitlement } from "../entitlement";
import { changePlan } from "../plan-change";
import { createPortalSession } from "../portal";
import { reconcile } from "../reconcile";
import { billingCustomer, billingSubscription, billingUsageReport, billingWebhookEvent } from "../schema/postgres";
import { syncSubscription } from "../subscriptions";
import { testConfig } from "../testing/config";
import { FakeStripe } from "../testing/fake-stripe";
import { signedWebhookRequest, stripeEvent } from "../testing/webhooks";
import type { BillingConfig, BillingContext } from "../types";
import { enqueueUsage, reportPendingUsage } from "../usage";
import { createWebhookHandler } from "../webhooks";
import { createTestDb } from "./helpers/db";

/** Two products of one company, billing through one Stripe account. Each has its own database. */
const SECRET = "whsec_test";
const NOW = new Date("2026-01-20T00:00:00Z");
const other: BillingConfig = {
  ...testConfig,
  app: "other",
  plans: { pro: { includedUnits: 10, priceLookupKey: "other_pro" } },
  fallbackPlan: null,
  overage: { priceLookupKey: "other_overage", meterEventName: "other_credits" },
};

let fake: FakeStripe;
let ctx: BillingContext;
let handle: (request: Request) => Promise<Response>;

beforeEach(async () => {
  fake = new FakeStripe();
  const { db } = await createTestDb();
  ctx = { db, stripe: fake.client(), config: testConfig, now: () => NOW };
  handle = createWebhookHandler(ctx, { secret: SECRET });
  fake.addCatalog(testConfig);
  fake.addCatalog(other);
});

const priceOf = (lookupKey: string) => String([...fake.prices.values()].find((p) => p.lookup_key === lookupKey)!.id);
const post = async (event: object) => handle(await signedWebhookRequest(event, { secret: SECRET }));
const events = () => ctx.db.select().from(billingWebhookEvent);
const subscriptions = () => ctx.db.select().from(billingSubscription);
const put = (id: string, customer: string, app: string | null, extra: object = {}) =>
  fake.putSubscription({ id, customer, status: "active", priceIds: [priceOf("test_pro_monthly")], app, metadata: { subject_id: "1" }, ...extra });

describe("config.app", () => {
  test.each([undefined, "", "Has Space", "UPPER", "a:b", "x".repeat(33)])("refuses %p", (app) => {
    expect(() => validateConfig({ ...testConfig, app: app as string })).toThrow(/app/);
  });
  test.each(["oktomerge", "app_2", "a-b", "x".repeat(32)])("accepts %p", (app) => {
    expect(() => validateConfig({ ...testConfig, app })).not.toThrow();
  });
});

describe("what the package creates names the app", () => {
  test("the customer, the Checkout Session and its subscription", async () => {
    await createCheckoutSession(ctx, { subjectId: "1", plan: "pro", successUrl: "https://a.test", cancelUrl: "https://a.test" });
    const params = (path: string) => fake.requests.find((r) => r.method === "POST" && r.path === path)!.params;
    expect(params("/v1/customers").metadata).toEqual({ subject_id: "1", context_kit_billing: "test" });
    expect(params("/v1/checkout/sessions").metadata).toEqual({ subject_id: "1", context_kit_billing: "test" });
    expect(params("/v1/checkout/sessions").subscription_data).toMatchObject({ metadata: { subject_id: "1", context_kit_billing: "test" } });
  });

  test("two apps with the same subject id get a customer each, also within Stripe's idempotency window", async () => {
    const mine = await ensureCustomer(ctx, "1");
    await ctx.db.delete(billingCustomer); // the other app has its own database
    const theirs = await ensureCustomer({ ...ctx, config: other }, "1");
    expect(theirs).not.toBe(mine);
  });

  test("a customer is only recovered after a failed create when it is this app's", async () => {
    fake.putCustomer("cus_theirs", { subject_id: "1" }, { app: "other" });
    fake.failNext((r) => r.method === "POST" && r.path === "/v1/customers", 500);
    expect(await ensureCustomer(ctx, "1")).not.toBe("cus_theirs");
  });

  test("the same source id in two apps reaches Stripe as two meter events", async () => {
    await ctx.db.insert(billingCustomer).values({ subjectId: "1", stripeCustomerId: "cus_1", livemode: false });
    put("sub_1", "cus_1", "test", { priceIds: [priceOf("test_pro_monthly"), priceOf("test_credit_overage")] });
    await syncSubscription(ctx, "sub_1");
    for (const config of [testConfig, other]) {
      const app = { ...ctx, config };
      await enqueueUsage(app, { sourceId: "42", subjectId: "1", value: 3, occurredAt: NOW });
      expect((await reportPendingUsage(app)).sent).toBe(1);
      await ctx.db.delete(billingUsageReport);
    }
    expect(fake.meterEvents.map((e) => e.identifier)).toEqual(["test:42", "other:42"]);
  });
});

describe("webhook events of another product", () => {
  const cases = (app: string | null) => {
    const sub = put("sub_theirs", "cus_theirs", app);
    const metadata = sub.metadata;
    return [
      stripeEvent("customer.subscription.updated", sub),
      stripeEvent("invoice.paid", { id: "in_1", object: "invoice", parent: { subscription_details: { subscription: "sub_theirs", metadata } } }),
      // An invoice event without the subscription's metadata says nothing, so the subscription is looked up.
      stripeEvent("invoice.paid", { id: "in_2", object: "invoice", parent: { subscription_details: { subscription: "sub_theirs", metadata: null } } }),
      stripeEvent("checkout.session.completed", {
        id: "cs_1", object: "checkout.session", mode: "subscription", customer: "cus_theirs", subscription: "sub_theirs", client_reference_id: "1", metadata, livemode: false,
      }),
    ];
  };

  test.each(["other", null])("are answered 200 and recorded as ignored (app %p)", async (app) => {
    for (const event of cases(app)) {
      const response = await post(event);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ outcome: "ignored" });
    }
    const stored = await events();
    expect(stored).toHaveLength(4);
    for (const row of stored) expect(row).toMatchObject({ outcome: "ignored", lastError: null, processedAt: NOW });
    expect(await subscriptions()).toEqual([]);
    expect(await ctx.db.select().from(billingCustomer)).toEqual([]);
  });

  test("cost no request to Stripe when the event itself names the other app", async () => {
    const [subscription, invoice] = cases("other");
    await post(subscription!);
    await post(invoice!);
    expect(fake.requests).toEqual([]);
  });

  test("an event with this app's value and an unknown subject still answers 500, so Stripe retries", async () => {
    const sub = put("sub_1", "cus_1", "test", { metadata: {} });
    expect((await post(stripeEvent("customer.subscription.created", sub))).status).toBe(500);
    expect((await events())[0]).toMatchObject({ outcome: null, processedAt: null, lastError: "unknown_subject" });
  });

  test("a subscription stored before keeps following Stripe when its tag is removed, so its end is not missed", async () => {
    await syncSubscription(ctx, String(put("sub_1", "cus_1", "test").id));
    const ended = put("sub_1", "cus_1", null, { status: "canceled", metadata: {}, endedAt: NOW.getTime() / 1000 });
    expect((await post(stripeEvent("customer.subscription.deleted", ended))).status).toBe(200);
    expect((await subscriptions())[0]).toMatchObject({ subjectId: "1", status: "canceled" });
  });

  test("nor does a stored one move to a subject the other app's metadata names", async () => {
    await syncSubscription(ctx, String(put("sub_1", "cus_1", "test").id));
    const retagged = put("sub_1", "cus_1", "other", { metadata: { subject_id: "9" } });
    expect(await (await post(stripeEvent("customer.subscription.updated", retagged))).json()).toMatchObject({ outcome: "processed" });
    expect((await subscriptions())[0]).toMatchObject({ subjectId: "1" });
  });

  test("a plan_key on another app's price is not one of this app's plans", async () => {
    fake.addPrice({ id: "price_addon", lookupKey: null, metadata: { plan_key: "fleet", context_kit_billing: "other" } });
    put("sub_1", "cus_1", "test", { priceIds: ["price_addon", priceOf("test_pro_monthly")] });
    await syncSubscription(ctx, "sub_1");
    expect((await subscriptions())[0]).toMatchObject({ planKey: "pro" });
  });

  test("another app's customer does not say whose a subscription is, although it has a subject id", async () => {
    fake.putCustomer("cus_shared", { subject_id: "9" }, { app: "other" });
    put("sub_1", "cus_shared", "test");
    expect(await syncSubscription(ctx, "sub_1")).toEqual({ outcome: "synced", subjectId: "1", subscriptionId: "sub_1" });
  });
});

describe("reconcile", () => {
  test("repairCustomers restores this app's customers only", async () => {
    fake.putCustomer("cus_mine", { subject_id: "1" });
    fake.putCustomer("cus_theirs", { subject_id: "2" }, { app: "other" });
    fake.putCustomer("cus_untagged", { subject_id: "3" }, { app: null });
    put("sub_theirs", "cus_theirs", "other");
    expect(await reconcile(ctx, { repairCustomers: true })).toMatchObject({ customers: 1, repairedCustomers: 1 });
    expect((await ctx.db.select().from(billingCustomer)).map((r) => r.stripeCustomerId)).toEqual(["cus_mine"]);
    expect(fake.requests.some((r) => r.params.customer === "cus_theirs")).toBe(false);
  });

  test("leaves another app's subscription on a shared customer alone", async () => {
    await ctx.db.insert(billingCustomer).values({ subjectId: "1", stripeCustomerId: "cus_1", livemode: false });
    fake.putCustomer("cus_1", { subject_id: "1" });
    put("sub_mine", "cus_1", "test");
    put("sub_theirs", "cus_1", "other");
    expect(await reconcile(ctx)).toMatchObject({ customers: 1, subscriptions: 1, unknownSubject: 0 });
    expect((await subscriptions()).map((r) => r.stripeSubscriptionId)).toEqual(["sub_mine"]);
  });
});

describe("a customer that also has another app's objects", () => {
  beforeEach(async () => {
    await ctx.db.insert(billingCustomer).values({ subjectId: "1", stripeCustomerId: "cus_1", livemode: false });
    fake.putCustomer("cus_1", { subject_id: "1" });
  });
  const checkout = () => createCheckoutSession(ctx, { subjectId: "1", plan: "pro", successUrl: "https://a.test", cancelUrl: "https://a.test" });

  test("can still check out, and the other app's open session and invoice are not touched", async () => {
    put("sub_theirs", "cus_1", "other", { openInvoicesFinalizedAt: [NOW.getTime() / 1000] });
    for (const invoice of fake.invoices.values()) invoice.amount_remaining = 500;
    fake.checkoutSessions.set("cs_theirs", { id: "cs_theirs", object: "checkout.session", customer: "cus_1", status: "open", metadata: { context_kit_billing: "other" } });
    expect((await checkout()).url).toContain("https://");
    expect(fake.checkoutSessions.get("cs_theirs")!.status).toBe("open");
  });

  test("an open invoice that does not say whose it is still has to be paid first", async () => {
    put("sub_old", "cus_1", "test", { status: "canceled", openInvoicesFinalizedAt: [NOW.getTime() / 1000] });
    for (const invoice of fake.invoices.values()) {
      invoice.amount_remaining = 500;
      (invoice.parent as { subscription_details: { metadata: unknown } }).subscription_details.metadata = null;
    }
    await expect(checkout()).rejects.toMatchObject({ name: "UnpaidInvoiceError", amountDue: 500 });
  });

  test("an open invoice from before its subscription was tagged still has to be paid first", async () => {
    // Made by hand in the Dashboard and tagged later. The invoice keeps the metadata of the time it was finalized.
    put("sub_hand", "cus_1", null, { metadata: { note: "by hand" }, openInvoicesFinalizedAt: [NOW.getTime() / 1000] });
    for (const invoice of fake.invoices.values()) invoice.amount_remaining = 500;
    Object.assign(fake.subscriptions.get("sub_hand")!, { metadata: { subject_id: "1", context_kit_billing: "test" } });
    expect(await syncSubscription(ctx, "sub_hand")).toMatchObject({ outcome: "synced" });
    Object.assign(fake.subscriptions.get("sub_hand")!, { status: "canceled" });
    await syncSubscription(ctx, "sub_hand");
    await expect(checkout()).rejects.toMatchObject({ name: "UnpaidInvoiceError" });
  });

  test("a stored subscription that lost its tag is still seen by reconcile, plan changes and Checkout", async () => {
    put("sub_1", "cus_1", "test");
    await syncSubscription(ctx, "sub_1");
    Object.assign(fake.subscriptions.get("sub_1")!, { metadata: {} });
    expect(await changePlan(ctx, { subjectId: "1", plan: "team", unitsUsed: 0 })).toMatchObject({ toPlan: "team" });
    Object.assign(fake.subscriptions.get("sub_1")!, { status: "canceled" });
    expect(await reconcile(ctx)).toMatchObject({ subscriptions: 1 });
    expect((await subscriptions())[0]).toMatchObject({ status: "canceled", planKey: "team" });
    // Reactivated by a support action, say, and the row does not know it yet.
    Object.assign(fake.subscriptions.get("sub_1")!, { status: "active" });
    await expect(checkout()).rejects.toMatchObject({ name: "AlreadySubscribedError" });
  });

  test("another app's metered item on the subscription is not the overage item", async () => {
    fake.addPrice({ id: "price_old", lookupKey: null, usageType: "metered" });
    const theirs = priceOf("other_overage");
    put("sub_1", "cus_1", "test", { priceIds: [priceOf("test_pro_monthly"), theirs] });
    await syncSubscription(ctx, "sub_1");
    expect((await subscriptions())[0]!.overagePriceId).toBeNull();
    put("sub_1", "cus_1", "test", { priceIds: [priceOf("test_pro_monthly"), "price_old", theirs] });
    await syncSubscription(ctx, "sub_1");
    expect((await subscriptions())[0]!.overagePriceId).toBe("price_old");
  });

  test("a plan change does not count or change the other app's subscription", async () => {
    put("sub_theirs", "cus_1", "other");
    await expect(changePlan(ctx, { subjectId: "1", plan: "team", unitsUsed: 0 })).rejects.toMatchObject({ reason: "no_active_subscription" });
    put("sub_mine", "cus_1", "test");
    expect(await changePlan(ctx, { subjectId: "1", plan: "team", unitsUsed: 0 })).toMatchObject({ subscriptionId: "sub_mine", synced: true });
    expect((await getEntitlement(ctx, "1")).plan).toBe("team");
  });

  test("completeCheckout refuses the other app's session, although it names the same subject", async () => {
    fake.checkoutSessions.set("cs_theirs", {
      id: "cs_theirs", object: "checkout.session", mode: "subscription", customer: "cus_1", status: "complete", subscription: "sub_theirs", client_reference_id: "1",
      metadata: { subject_id: "1", context_kit_billing: "other" },
    });
    await expect(completeCheckout(ctx, "cs_theirs", { subjectId: "1" })).rejects.toThrow(/another/);
  });
});

describe("the catalog", () => {
  const catalog: Catalog = {
    currency: "usd",
    plans: { pro: { productName: "Pro", unitAmount: 2900 }, team: { productName: "Team", unitAmount: 7900 }, fleet: { productName: "Fleet", unitAmount: 19900 } },
    overage: { productName: "Credits", unitAmount: 12, meterDisplayName: "Credits" },
  };
  const theirs: BillingConfig = { ...testConfig, app: "other" };
  const creates = () => fake.requests.filter((r) => r.method === "POST");
  beforeEach(() => {
    fake = new FakeStripe();
    ctx = { ...ctx, stripe: fake.client() };
  });

  test("products, prices and the portal configuration are tagged", async () => {
    await bootstrapCatalog(ctx.stripe, testConfig, catalog);
    for (const object of [...fake.products.values(), ...fake.prices.values(), ...fake.portalConfigurations.values()]) {
      expect(object.metadata).toMatchObject({ context_kit_billing: "test" });
    }
  });

  test("a second app with the same lookup keys is refused and changes nothing", async () => {
    await bootstrapCatalog(ctx.stripe, testConfig, catalog);
    fake.requests.length = 0;
    await expect(bootstrapCatalog(ctx.stripe, theirs, catalog)).rejects.toThrow(/belongs to app "test".*lookup key/s);
    expect(creates()).toEqual([]);
  });

  test("an untagged price on another app's product is refused too", async () => {
    await bootstrapCatalog(ctx.stripe, testConfig, catalog);
    for (const price of fake.prices.values()) price.metadata = {};
    await expect(bootstrapCatalog(ctx.stripe, theirs, catalog)).rejects.toThrow(/belongs to app "test"/);
  });

  test("a price without any tag is adopted, as for one made by hand", async () => {
    await bootstrapCatalog(ctx.stripe, testConfig, catalog);
    for (const object of [...fake.products.values(), ...fake.prices.values()]) object.metadata = {};
    expect((await bootstrapCatalog(ctx.stripe, testConfig, catalog)).created).toEqual([]);
  });

  test("a second app with its own lookup keys but the same meter event name is refused", async () => {
    await bootstrapCatalog(ctx.stripe, testConfig, catalog);
    fake.requests.length = 0;
    const sameMeter = { ...other, overage: { ...other.overage, meterEventName: testConfig.overage.meterEventName } };
    await expect(bootstrapCatalog(ctx.stripe, sameMeter, catalog)).rejects.toThrow(/meter.*app "test"/is);
    expect(creates()).toEqual([]);
  });

  test("two apps with their own names have a catalog and a portal each", async () => {
    const mine = await bootstrapCatalog(ctx.stripe, testConfig, catalog);
    const second = await bootstrapCatalog(ctx.stripe, other, catalog);
    expect(second.portalConfigurationId).not.toBe(mine.portalConfigurationId);
    expect(second.meterId).not.toBe(mine.meterId);
    await ctx.db.insert(billingCustomer).values({ subjectId: "1", stripeCustomerId: "cus_1", livemode: false });
    await createPortalSession({ ...ctx, config: other }, { subjectId: "1", returnUrl: "https://a.test" });
    expect(fake.requests.at(-1)!.params.configuration).toBe(second.portalConfigurationId);
  });

  test("Checkout does not sell another app's price", async () => {
    await bootstrapCatalog(ctx.stripe, testConfig, catalog);
    const input = { subjectId: "1", plan: "pro", successUrl: "https://a.test", cancelUrl: "https://a.test" };
    await expect(createCheckoutSession({ ...ctx, config: theirs }, input)).rejects.toThrow(/belongs to app "test"/);
    expect(await getCustomerId(ctx.db, "1")).toBeNull();
    expect(await ctx.db.select().from(billingCustomer).where(eq(billingCustomer.subjectId, "1"))).toEqual([]);
  });
});

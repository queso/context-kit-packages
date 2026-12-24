import { describe, test, expect } from "bun:test";
import Stripe from "stripe";
import { createStripeClient } from "../stripe-client";
import { buildCheckoutParams } from "../checkout";
import { buildMeterEventParams } from "../usage";
import { buildPlanChangeParams, buildPlanPreviewParams } from "../plan-change";
import { buildPortalParams } from "../portal";
import { bootstrapCatalog } from "../bootstrap";
import { testConfig } from "../testing/config";

/**
 * Sends the package's real request parameters to stripe-mock, Stripe's official
 * mock server, which validates every request against Stripe's OpenAPI spec and
 * rejects unknown or mistyped parameters. stripe-mock is stateless and returns
 * fixed fixtures, so this suite checks request shapes only; behaviour is tested
 * against the stateful fake in the other files.
 *
 * Start it with:
 *   docker run --rm -p 12111:12111 stripe/stripe-mock
 * and set STRIPE_MOCK_URL=http://localhost:12111. CI sets REQUIRE_STRIPE_MOCK so
 * a missing server fails the job instead of skipping.
 */

const url = process.env.STRIPE_MOCK_URL ?? "";
const enabled = /^https?:\/\//.test(url);

if (process.env.REQUIRE_STRIPE_MOCK && !enabled) {
  throw new Error("REQUIRE_STRIPE_MOCK is set but STRIPE_MOCK_URL is missing or not an http(s) URL");
}
if (!enabled) {
  console.warn(
    "\n[billing] stripe-mock suite SKIPPED: set STRIPE_MOCK_URL=http://localhost:12111 " +
      "(docker run --rm -p 12111:12111 stripe/stripe-mock) to check request shapes against Stripe's OpenAPI spec.\n"
  );
}

function client(): Stripe {
  const parsed = new URL(url);
  return createStripeClient("sk_test_123", {
    host: parsed.hostname,
    port: Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80)),
    protocol: parsed.protocol === "https:" ? "https" : "http",
    maxNetworkRetries: 0,
  });
}

describe.skipIf(!enabled)("request shapes accepted by stripe-mock (Stripe's OpenAPI spec)", () => {
  test("Checkout Session with the month-start billing_cycle_anchor_config", async () => {
    const params = buildCheckoutParams(testConfig, {
      subjectId: "100",
      customer: "cus_123",
      basePriceId: "price_base",
      overagePriceId: "price_over",
      successUrl: "https://app.test/ok?session_id={CHECKOUT_SESSION_ID}",
      cancelUrl: "https://app.test/no",
      anchorToMonthStart: true,
    });
    expect(params.subscription_data?.billing_cycle_anchor_config).toBeDefined();
    const session = await client().checkout.sessions.create(params);
    expect(session.object).toBe("checkout.session");
  });

  test("Checkout Session with Stripe Tax collection on", async () => {
    const params = buildCheckoutParams(
      { ...testConfig, automaticTax: true },
      {
        subjectId: "100",
        customer: "cus_123",
        basePriceId: "price_base",
        overagePriceId: "price_over",
        successUrl: "https://app.test/ok",
        cancelUrl: "https://app.test/no",
        anchorToMonthStart: false,
      }
    );
    expect((await client().checkout.sessions.create(params)).object).toBe("checkout.session");
  });

  test("customer create with subject metadata and an idempotency key", async () => {
    const customer = await client().customers.create(
      { metadata: { subject_id: "100" }, name: "octo-org" },
      { idempotencyKey: "context-kit-billing:customer:100" }
    );
    expect(customer.object).toBe("customer");
  });

  test("portal session, and the lookup and update of its configuration", async () => {
    expect((await client().billingPortal.configurations.list({ active: true, limit: 100 })).object).toBe("list");
    const params = buildPortalParams({ headline: "h", privacyPolicyUrl: "https://app.test/p", termsOfServiceUrl: "https://app.test/t", defaultReturnUrl: "https://app.test/b" });
    const updated = await client().billingPortal.configurations.update("bpc_123", { active: true, ...params });
    expect(updated.object).toBe("billing_portal.configuration");
    const session = await client().billingPortal.sessions.create({ customer: "cus_123", return_url: "https://app.test/b", configuration: "bpc_123" });
    expect(session.object).toBe("billing_portal.session");
  });

  test("plan change: the preview, its lines, and the subscription update", async () => {
    const preview = await client().invoices.createPreview(
      buildPlanPreviewParams({ customer: "cus_123", subscription: "sub_123", itemId: "si_123", priceId: "price_team" })
    );
    expect(preview.object).toBe("invoice");
    expect((await client().invoices.listLineItems("upcoming_in_123", { limit: 100 })).object).toBe("list");
    const updated = await client().subscriptions.update("sub_123", buildPlanChangeParams("si_123", "price_team"), {
      idempotencyKey: "context-kit-billing:plan:sub_123:price_team:1",
    });
    expect(updated.object).toBe("subscription");
  });

  test("meter event", async () => {
    const params = buildMeterEventParams(
      { eventName: "test_credits", identifier: "test:run_1", occurredAt: new Date(), value: 3 },
      "cus_123"
    );
    const event = await client().billing.meterEvents.create(params, { idempotencyKey: "context-kit-billing:meter:run_1" });
    expect(event.object).toBe("billing.meter_event");
  });

  test("subscription retrieve and list with the expansions sync uses", async () => {
    const stripe = client();
    expect((await stripe.subscriptions.retrieve("sub_123", { expand: ["latest_invoice", "customer"] })).object).toBe("subscription");
    const list = await stripe.subscriptions.list({ customer: "cus_123", status: "all", expand: ["data.latest_invoice"], limit: 100 });
    expect(list.object).toBe("list");
  });

  test("open and latest paid invoices of a subscription (grace period start)", async () => {
    expect((await client().invoices.list({ subscription: "sub_123", status: "open", limit: 100 })).object).toBe("list");
    expect((await client().invoices.list({ subscription: "sub_123", status: "paid", limit: 1 })).object).toBe("list");
  });

  test("price lookup by lookup key, with its product, and by meter", async () => {
    const list = await client().prices.list({ lookup_keys: ["test_pro_monthly"], active: true, limit: 10, expand: ["data.product"] });
    expect(list.object).toBe("list");
    expect((await client().prices.list({ recurring: { meter: "mtr_123" }, limit: 100 })).object).toBe("list");
  });

  test("bootstrap: meter, products, licensed and metered prices", async () => {
    // stripe-mock's fixtures never match our lookup keys or event name, so
    // bootstrap takes the create path for everything.
    const result = await bootstrapCatalog(client(), testConfig, {
      currency: "usd",
      plans: {
        pro: { productName: "Pro", unitAmount: 2900 },
        team: { productName: "Team", unitAmount: 7900 },
        fleet: { productName: "Fleet", unitAmount: 19900 },
      },
      overage: { productName: "Credits", unitAmount: 12, meterDisplayName: "Credits" },
    });
    // Meter, three plans and the overage with a product and a price each, and the portal configuration.
    expect(result.created).toHaveLength(10);

  });

  test("an unknown parameter is rejected, so the checks above have teeth", async () => {
    await expect(
      client().checkout.sessions.create({ mode: "subscription", not_a_real_param: 1 } as never)
    ).rejects.toThrow(/additional properties/);
  });

  test("the invoice item list a plan change's time is read from, with its price expanded", async () => {
    const items = await client().invoiceItems.list({
      customer: "cus_123",
      created: { gte: 1_767_225_600 },
      limit: 100,
      expand: ["data.pricing.price_details.price"],
    });
    expect(items.data[0]?.object).toBe("invoiceitem");
  });
});

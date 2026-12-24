import { describe, test, expect, beforeEach } from "bun:test";
import { bootstrapCatalog, type Catalog } from "../bootstrap";
import { createPortalSession } from "../portal";
import { billingCustomer } from "../schema/postgres";
import { createTestDb } from "./helpers/db";
import { FakeStripe } from "./helpers/fake-stripe";
import { testConfig } from "./helpers/config";
import type { BillingContext } from "../types";

const catalog: Catalog = {
  currency: "usd",
  plans: {
    pro: { productName: "Test Pro", unitAmount: 2900 },
    team: { productName: "Test Team", unitAmount: 7900 },
    fleet: { productName: "Test Fleet", unitAmount: 19900 },
  },
  overage: { productName: "Test credits", unitAmount: 12, meterDisplayName: "Test credits" },
};
const PATH = "/v1/billing_portal/configurations";
let fake: FakeStripe;
beforeEach(() => {
  fake = new FakeStripe();
});
const creates = () => fake.requests.filter((r) => r.method === "POST" && r.path === PATH);
const updates = () => fake.requests.filter((r) => r.method === "POST" && r.path.startsWith(`${PATH}/`));

describe("bootstrapCatalog: Customer Portal configuration", () => {
  test("creates one with cards, invoices and cancellation at period end, and no plan changes or pausing", async () => {
    const result = await bootstrapCatalog(fake.client(), testConfig, catalog);
    expect(creates().map((r) => r.params)).toEqual([
      {
        features: {
          payment_method_update: { enabled: "true" },
          invoice_history: { enabled: "true" },
          subscription_cancel: { enabled: "true", mode: "at_period_end", proration_behavior: "none" },
          subscription_update: { enabled: "false" },
          subscription_pause: { enabled: "false" },
          customer_update: { enabled: "false" },
        },
        metadata: { context_kit_billing: "test_credits" },
      },
    ]);
    const [id] = fake.portalConfigurations.keys();
    expect(result.portalConfigurationId).toBe(id!);
    expect(result.created).toContain(`portal configuration ${id}`);
  });

  test("a second run finds it and writes nothing", async () => {
    const first = await bootstrapCatalog(fake.client(), testConfig, catalog);
    fake.requests.length = 0;
    const second = await bootstrapCatalog(fake.client(), testConfig, catalog);
    expect(second.portalConfigurationId).toBe(first.portalConfigurationId);
    expect(second.created).toEqual([]);
    expect(second.updated).toEqual([]);
    expect(fake.requests.filter((r) => r.method === "POST")).toHaveLength(0);
  });

  test.each([
    ["plan changes were turned on", (c: any) => (c.features.subscription_update.enabled = true)],
    ["cancellation became immediate", (c: any) => (c.features.subscription_cancel.mode = "immediately")],
    ["it was deactivated", (c: any) => (c.active = false)],
  ])("a run after %s puts it back, in place", async (_name, tamper) => {
    const { portalConfigurationId: id } = await bootstrapCatalog(fake.client(), testConfig, catalog);
    const configuration = fake.portalConfigurations.get(id)!;
    tamper(configuration);

    const again = await bootstrapCatalog(fake.client(), testConfig, catalog);

    expect(again.portalConfigurationId).toBe(id);
    expect(again.updated).toEqual([`portal configuration ${id}`]);
    expect(updates().map((r) => r.path)).toEqual([`${PATH}/${id}`]);
    expect(creates()).toHaveLength(1);
    expect(configuration).toMatchObject({
      active: true,
      features: { subscription_update: { enabled: false }, subscription_cancel: { enabled: true, mode: "at_period_end" } },
    });
  });

  test("sends the legal links, headline and return URL, and updates them when they change", async () => {
    const portal = { headline: "OKtoMerge billing", privacyPolicyUrl: "https://app.test/privacy", termsOfServiceUrl: "https://app.test/terms", defaultReturnUrl: "https://app.test/billing" };
    await bootstrapCatalog(fake.client(), testConfig, { ...catalog, portal });
    expect(creates()[0]?.params).toMatchObject({
      business_profile: { headline: portal.headline, privacy_policy_url: portal.privacyPolicyUrl, terms_of_service_url: portal.termsOfServiceUrl },
      default_return_url: portal.defaultReturnUrl,
    });
    await bootstrapCatalog(fake.client(), testConfig, { ...catalog, portal: { ...portal, privacyPolicyUrl: "https://app.test/privacy-2" } });
    expect(updates()[0]?.params).toMatchObject({ business_profile: { privacy_policy_url: "https://app.test/privacy-2" } });
  });

  test("another app's configuration, and the account's default one, are not touched", async () => {
    fake.putPortalConfiguration("bpc_default", {}, { is_default: true });
    fake.putPortalConfiguration("bpc_other", { context_kit_billing: "other_app_credits" });
    const { portalConfigurationId } = await bootstrapCatalog(fake.client(), testConfig, catalog);
    expect(["bpc_default", "bpc_other"]).not.toContain(portalConfigurationId);
    expect(updates()).toHaveLength(0);
  });

  test("finds its configuration past the first page", async () => {
    const { portalConfigurationId } = await bootstrapCatalog(fake.client(), testConfig, catalog);
    const own = fake.portalConfigurations.get(portalConfigurationId)!;
    fake.portalConfigurations.clear();
    for (let i = 0; i < 100; i++) fake.putPortalConfiguration(`bpc_${i}`, {});
    fake.portalConfigurations.set(portalConfigurationId, own);
    expect((await bootstrapCatalog(fake.client(), testConfig, catalog)).portalConfigurationId).toBe(portalConfigurationId);
  });
});

describe("createPortalSession", () => {
  let ctx: BillingContext;
  beforeEach(async () => {
    const { db } = await createTestDb();
    ctx = { db, stripe: fake.client(), config: testConfig };
    await db.insert(billingCustomer).values({ subjectId: "100", stripeCustomerId: "cus_100", livemode: false });
  });
  const session = () => fake.requests.find((r) => r.path === "/v1/billing_portal/sessions");

  test("opens the hosted portal for the subject's customer with the bootstrapped configuration", async () => {
    fake.putPortalConfiguration("bpc_default", {}, { is_default: true });
    const { portalConfigurationId } = await bootstrapCatalog(fake.client(), testConfig, catalog);
    const { url } = await createPortalSession(ctx, { subjectId: "100", returnUrl: "https://app.test/billing" });
    expect(url).toMatch(/^https:\/\/billing\.stripe\.com\//);
    expect(session()?.params).toEqual({
      customer: "cus_100",
      return_url: "https://app.test/billing",
      configuration: portalConfigurationId,
    });
  });

  test("a configuration id passed by the app is used as it is", async () => {
    await createPortalSession(ctx, { subjectId: "100", returnUrl: "https://app.test/b", configuration: "bpc_123" });
    expect(session()?.params.configuration).toBe("bpc_123");
    expect(fake.requests).toHaveLength(1);
  });

  test("without a bootstrapped configuration it fails instead of opening the account's default portal", async () => {
    fake.putPortalConfiguration("bpc_default", {}, { is_default: true });
    fake.putPortalConfiguration("bpc_off", { context_kit_billing: "test_credits" }, { active: false });
    await expect(createPortalSession(ctx, { subjectId: "100", returnUrl: "https://app.test/b" })).rejects.toThrow(/run bootstrapCatalog/);
    expect(session()).toBeUndefined();
  });

  test("refuses a subject that has never checked out", async () => {
    await expect(createPortalSession(ctx, { subjectId: "nobody", returnUrl: "https://app.test/b" })).rejects.toThrow(/no Stripe customer/);
  });
});

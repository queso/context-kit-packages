import { beforeEach, describe, expect, test } from "bun:test";
import * as pkg from "../index";
import { bootstrapCatalog } from "../bootstrap";
import { testConfig } from "../testing/config";
import { FakeStripe } from "../testing/fake-stripe";
import { createTestDb } from "./helpers/db";

/** Each refusal has its own class, so an app tells them apart without reading messages. */
let fake: FakeStripe;
let billing: pkg.Billing;
beforeEach(async () => {
  fake = new FakeStripe();
  const { db } = await createTestDb();
  billing = pkg.createBilling({ db, stripe: fake.client(), config: testConfig });
});

const urls = { successUrl: "https://a.test", cancelUrl: "https://a.test" };
const record = { sourceId: "run_1", subjectId: "1", value: 1, occurredAt: new Date() };

const refusals: [string, new (...args: never[]) => Error, () => Promise<unknown>, object][] = [
  ["a portal for a subject without a customer", pkg.NoCustomerError, () => billing.createPortalSession({ subjectId: "1", returnUrl: "https://a.test" }), { subjectId: "1" }],
  [
    "a portal before bootstrapCatalog",
    pkg.CatalogError,
    async () => {
      await billing.ensureCustomer("1");
      return billing.createPortalSession({ subjectId: "1", returnUrl: "https://a.test" });
    },
    {},
  ],
  [
    "another subject's Checkout Session",
    pkg.CheckoutSessionMismatchError,
    async () => {
      fake.addCatalog(testConfig);
      const { id } = await billing.createCheckoutSession({ subjectId: "1", plan: "pro", ...urls });
      return billing.completeCheckout(id, { subjectId: "2" });
    },
    { subjectId: "2" },
  ],
  ["Checkout before bootstrapCatalog", pkg.CatalogError, () => billing.createCheckoutSession({ subjectId: "1", plan: "pro", ...urls }), {}],
  ["a plan that cannot be bought", pkg.UnknownPlanError, () => billing.createCheckoutSession({ subjectId: "1", plan: "free", ...urls }), { plan: "free" }],
  ["a subject id Stripe cannot take", pkg.InvalidInputError, () => billing.ensureCustomer(""), { field: "subjectId" }],
  ["a source id that is too long", pkg.InvalidInputError, () => billing.enqueueUsage({ ...record, sourceId: "x".repeat(501) }), { field: "sourceId" }],
  ["a value that is not a whole number", pkg.InvalidInputError, () => billing.enqueueUsage({ ...record, value: 1.5 }), { field: "value" }],
  ["a plan change without the units used", pkg.InvalidInputError, () => billing.changePlan({ subjectId: "1", plan: "pro", unitsUsed: -1 }), { field: "unitsUsed" }],
  ["a config that is not valid", pkg.BillingConfigError, async () => pkg.validateConfig({ ...testConfig, gracePeriodDays: -1 }), {}],
  ["a webhook without a secret", pkg.BillingConfigError, () => billing.webhookHandler(new Request("https://a.test")), {}],
  ["a catalog without a plan's price", pkg.InvalidInputError, () => bootstrapCatalog(fake.client(), testConfig, { currency: "usd", plans: {}, overage: { productName: "o", unitAmount: 1, meterDisplayName: "o" } }), { field: "catalog.plans" }],
  [
    "two customers for one subject",
    pkg.DuplicateCustomersError,
    () => {
      fake.putCustomer("cus_a", { subject_id: "1" });
      fake.putCustomer("cus_b", { subject_id: "1" });
      fake.failNext((r) => r.method === "POST" && r.path === "/v1/customers", 500);
      return billing.ensureCustomer("1");
    },
    { subjectId: "1", customerIds: ["cus_a", "cus_b"] },
  ],
];

describe("typed errors", () => {
  test.each(refusals)("%s", async (_name, type, refuse, fields) => {
    const error = await refuse().then(() => null, (err: unknown) => err);
    expect(error).toBeInstanceOf(type);
    expect(error).toBeInstanceOf(pkg.BillingError);
    expect(error).toMatchObject({ name: type.name, ...fields });
  });

  test("a sync that keeps losing to others stops with a typed error instead of running for ever", async () => {
    const { pro } = fake.addCatalog(testConfig);
    const put = () => fake.putSubscription({ id: "sub_1", customer: "cus_1", status: "active", priceIds: [pro!], metadata: { subject_id: "1" } });
    put();
    await billing.syncSubscription("sub_1");
    const other = pkg.createBilling({ db: billing.ctx.db, stripe: fake.client(), config: testConfig });
    let nested = false;
    fake.afterHandling = async (r) => {
      if (nested || r.path !== "/v1/subscriptions/sub_1") return;
      nested = true;
      await other.syncSubscription("sub_1");
      nested = false;
    };
    await expect(billing.syncSubscription("sub_1")).rejects.toBeInstanceOf(pkg.SyncConflictError);
  });

  test("the package throws no plain Error of its own", async () => {
    // Everything that ships: the testing export and the schema too, but not the tests.
    const files = [...new Bun.Glob("**/*.ts").scanSync(`${import.meta.dir}/..`)].filter((file) => !/^__(tests|live)__\//.test(file));
    expect(files).toContain("testing/fake-stripe.ts");
    expect(files.length).toBeGreaterThan(10);
    for (const file of files) expect([file, (await Bun.file(`${import.meta.dir}/../${file}`).text()).includes("new Error(")]).toEqual([file, false]);
  });
});

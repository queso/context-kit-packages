import { beforeEach, describe, expect, test } from "bun:test";
import type Stripe from "stripe";
import { BillingError } from "../errors";
import { FakeStripe, parseStripeForm } from "../testing/fake-stripe";

/** Behaviour of the shipped fake that this package's own tests do not reach through its code. */
let fake: FakeStripe;
let stripe: Stripe;
beforeEach(() => {
  fake = new FakeStripe();
  stripe = fake.client();
});

describe("parseStripeForm", () => {
  test("builds nested objects and arrays", () => {
    expect(parseStripeForm("a[b][0][c]=x&a[b][1][c]=y&d=z")).toEqual({ a: { b: [{ c: "x" }, { c: "y" }] }, d: "z" });
  });

  test.each(["__proto__[polluted]=1", "constructor[prototype][polluted]=1", "a[__proto__][polluted]=1", "a[0][constructor][prototype][polluted]=1", "prototype=1", "a[0]=x&a[__proto__][polluted]=1"])(
    "refuses %s and leaves Object.prototype and Array.prototype alone",
    (body) => {
      const before = [Object.prototype, Array.prototype].map((p) => Object.getOwnPropertyNames(p));
      expect(() => parseStripeForm(body)).toThrow(BillingError);
      expect([Object.prototype, Array.prototype].map((p) => Object.getOwnPropertyNames(p))).toEqual(before);
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    }
  );
});

describe("metadata of an update", () => {
  test("a portal configuration merges it like Stripe: new keys are added, an empty value removes one, the rest stays", async () => {
    fake.putPortalConfiguration("bpc_1", { keep: "1", change: "1", drop: "1" });
    const updated = await stripe.billingPortal.configurations.update("bpc_1", { metadata: { change: "2", drop: "", add: "3" } });
    expect(updated.metadata).toEqual({ keep: "1", change: "2", add: "3" });
    expect((await stripe.billingPortal.configurations.update("bpc_1", { active: false })).metadata).toEqual({ keep: "1", change: "2", add: "3" });
    expect((await stripe.billingPortal.configurations.update("bpc_1", { metadata: "" })).metadata).toEqual({});
  });

  test("so does a customer", async () => {
    fake.putCustomer("cus_1", { keep: "1", drop: "1" }, { app: null });
    expect((await stripe.customers.update("cus_1", { metadata: { drop: "" } })).metadata).toEqual({ keep: "1" });
  });
});

describe("a list filtered by a customer", () => {
  const lists: [string, (customer: string) => Promise<{ data: unknown[] }>][] = [
    ["subscriptions", (customer) => stripe.subscriptions.list({ customer })],
    ["invoices", (customer) => stripe.invoices.list({ customer })],
    ["invoice items", (customer) => stripe.invoiceItems.list({ customer })],
    ["Checkout Sessions", (customer) => stripe.checkout.sessions.list({ customer })],
  ];
  test.each(lists)("%s: 400 for one that never existed and for a deleted one, empty for one without any", async (_name, list) => {
    fake.putCustomer("cus_1");
    fake.putCustomer("cus_gone");
    fake.deleteCustomer("cus_gone");
    for (const id of ["cus_never", "cus_gone"]) {
      await expect(list(id)).rejects.toMatchObject({ statusCode: 400, code: "resource_missing" });
    }
    expect((await list("cus_1")).data).toEqual([]);
  });
});

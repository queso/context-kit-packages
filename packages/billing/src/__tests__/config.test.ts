import { describe, test, expect } from "bun:test";
import { validateConfig } from "../config";
import { noFreePlanConfig, testConfig } from "../testing/config";

describe("validateConfig", () => {
  test("accepts the OKtoMerge-shaped config", () => {
    expect(() => validateConfig(testConfig)).not.toThrow();
  });

  test("accepts a config without a free tier (fallbackPlan: null)", () => {
    expect(() => validateConfig(noFreePlanConfig)).not.toThrow();
  });

  test.each(["nope", "toString"])("rejects a fallback plan that is not in plans: %s", (fallbackPlan) => {
    expect(() => validateConfig({ ...testConfig, fallbackPlan })).toThrow(/fallbackPlan "/);
  });

  test("rejects a config that does not say what the fallback is, instead of assuming no plan", () => {
    const { fallbackPlan: _, ...rest } = testConfig;
    expect(() => validateConfig(rest as never)).toThrow(/fallbackPlan .*null/);
  });

  test("with no fallback plan, every plan needs a Stripe price", () => {
    expect(() => validateConfig({ ...testConfig, fallbackPlan: null })).toThrow(/"free" needs a priceLookupKey/);
  });

  test("rejects a fallback plan with a Stripe price", () => {
    expect(() =>
      validateConfig({
        ...testConfig,
        plans: { ...testConfig.plans, free: { includedUnits: 50, priceLookupKey: "x" } },
      })
    ).toThrow(/fallback plan "free" must not have a priceLookupKey/);
  });

  test("rejects a paid plan without a price lookup key", () => {
    expect(() =>
      validateConfig({ ...testConfig, plans: { ...testConfig.plans, pro: { includedUnits: 250 } } })
    ).toThrow(/pro/);
  });

  test("rejects two plans sharing a lookup key", () => {
    expect(() =>
      validateConfig({
        ...testConfig,
        plans: {
          ...testConfig.plans,
          team: { includedUnits: 750, priceLookupKey: testConfig.plans.pro!.priceLookupKey },
        },
      })
    ).toThrow(/lookup key/i);
  });

  test("rejects a plan lookup key equal to the overage lookup key", () => {
    expect(() =>
      validateConfig({
        ...testConfig,
        plans: {
          ...testConfig.plans,
          pro: { includedUnits: 250, priceLookupKey: testConfig.overage.priceLookupKey },
        },
      })
    ).toThrow(/lookup key/i);
  });

  test("rejects an unknown allowance mode", () => {
    expect(() => validateConfig({ ...testConfig, allowance: "half" as never })).toThrow(/allowance/);
    expect(validateConfig({ ...testConfig, allowance: "full" }).allowance).toBe("full");
  });

  test.each([-1, 2.5, Number.NaN])("rejects includedUnits %p", (bad) => {
    expect(() =>
      validateConfig({ ...testConfig, plans: { ...testConfig.plans, free: { includedUnits: bad } } })
    ).toThrow(/includedUnits/);
  });

  test.each([-1, 1.5])("rejects gracePeriodDays %p", (bad) => {
    expect(() => validateConfig({ ...testConfig, gracePeriodDays: bad })).toThrow(/gracePeriodDays/);
  });

  test.each([-1, 73])("rejects invoiceGraceHours %p (Stripe allows 0 to 72)", (bad) => {
    expect(() => validateConfig({ ...testConfig, invoiceGraceHours: bad })).toThrow(
      /invoiceGraceHours/
    );
  });
});

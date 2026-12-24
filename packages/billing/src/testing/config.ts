import type { BillingConfig } from "../types.js";

const paidPlans = {
  pro: { includedUnits: 250, priceLookupKey: "test_pro_monthly" },
  team: { includedUnits: 750, priceLookupKey: "test_team_monthly" },
  fleet: { includedUnits: 2000, priceLookupKey: "test_fleet_monthly" },
};

/** An app with a free tier: a subject without a paying subscription is on "free". */
export const testConfig: BillingConfig = {
  app: "test",
  plans: { free: { includedUnits: 50 }, ...paidPlans },
  fallbackPlan: "free",
  overage: { priceLookupKey: "test_credit_overage", meterEventName: "test_credits" },
  gracePeriodDays: 7,
};

/** OKtoMerge's plan table (oktomerge#10): no free tier, so no paying subscription means no plan. */
export const noFreePlanConfig: BillingConfig = { ...testConfig, plans: paidPlans, fallbackPlan: null };

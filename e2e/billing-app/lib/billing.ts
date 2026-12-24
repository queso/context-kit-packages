import { type Billing, createBilling } from "@context-kit/billing"
import { db } from "@/db"

let instance: Billing | undefined

export function getBilling(): Billing {
  instance ??= createBilling({
    db,
    secretKey: process.env.STRIPE_SECRET_KEY ?? "",
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET ?? "",
    config: {
      plans: {
        free: { includedUnits: 0 },
        pro: { includedUnits: 250, priceLookupKey: "okm_pro_monthly" },
        team: { includedUnits: 750, priceLookupKey: "okm_team_monthly" },
        fleet: { includedUnits: 2000, priceLookupKey: "okm_fleet_monthly" },
      },
      freePlan: "free",
      overage: { priceLookupKey: "okm_credit_overage", meterEventName: "okm_credits" },
      gracePeriodDays: 7,
      invoiceGraceHours: 24,
    },
  })
  return instance
}

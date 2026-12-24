import { type Billing, createBilling } from "@context-kit/billing"
import { db } from "@/db"

let instance: Billing | undefined

export function getBilling(): Billing {
  instance ??= createBilling({
    db,
    secretKey: process.env.STRIPE_SECRET_KEY ?? "",
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET,
    meterErrorWebhookSecret: process.env.STRIPE_METER_ERROR_WEBHOOK_SECRET,
    config: {
      plans: {
        pro: { includedUnits: 250, priceLookupKey: "okm_pro_monthly" },
        team: { includedUnits: 750, priceLookupKey: "okm_team_monthly" },
        fleet: { includedUnits: 2000, priceLookupKey: "okm_fleet_monthly" },
      },
      fallbackPlan: null,
      overage: { priceLookupKey: "okm_credit_overage", meterEventName: "okm_credits" },
      gracePeriodDays: 7,
      invoiceGraceHours: 23, // an hour less than the setting in Stripe, see step 12
    },
  })
  return instance
}

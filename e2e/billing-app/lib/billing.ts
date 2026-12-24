import { type BillingConfig, createBilling } from "@context-kit/billing"
import { db } from "@/db"

export const billingConfig = {
  app: "oktomerge", // on everything the package creates in Stripe, never change it
  plans: {
    pro: { includedUnits: 250, priceLookupKey: "okm_pro_monthly" },
    team: { includedUnits: 750, priceLookupKey: "okm_team_monthly" },
    fleet: { includedUnits: 2000, priceLookupKey: "okm_fleet_monthly" },
  },
  fallbackPlan: null,
  overage: { priceLookupKey: "okm_credit_overage", meterEventName: "okm_credits" },
  gracePeriodDays: 7,
  invoiceGraceHours: 23, // an hour less than the setting in Stripe, see step 12
} satisfies BillingConfig

const create = () =>
  createBilling({
    db,
    secretKey: process.env.STRIPE_SECRET_KEY ?? "",
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET,
    meterErrorWebhookSecret: process.env.STRIPE_METER_ERROR_WEBHOOK_SECRET,
    config: billingConfig,
    onError: (error, context) => console.error("billing", context, error), // your logger
  })

let instance: ReturnType<typeof create> | undefined

export const getBilling = () => (instance ??= create())

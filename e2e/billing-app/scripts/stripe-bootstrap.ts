import { bootstrapCatalog } from "@context-kit/billing"
import { getBilling } from "@/lib/billing"

const { stripe, config } = getBilling()

const result = await bootstrapCatalog(stripe, config, {
  currency: "usd",
  plans: {
    pro: { productName: "OKtoMerge Pro", unitAmount: 2900 }, // in cents
    team: { productName: "OKtoMerge Team", unitAmount: 7900 },
    fleet: { productName: "OKtoMerge Fleet", unitAmount: 19900 },
  },
  overage: { productName: "OKtoMerge credits", unitAmount: 12, meterDisplayName: "Credits" },
  portal: {
    headline: "OKtoMerge billing",
    privacyPolicyUrl: "https://example.com/privacy",
    termsOfServiceUrl: "https://example.com/terms",
  },
})
console.log(result)

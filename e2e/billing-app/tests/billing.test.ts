import { expect, mock, test } from "bun:test"
import { createBilling } from "@context-kit/billing"
import { FakeStripe, signedWebhookRequest, stripeEvent } from "@context-kit/billing/testing"
import { renderToStaticMarkup } from "react-dom/server"
import { db } from "@/db"
import { accounts } from "@/db/schema"
import { billingConfig } from "@/lib/billing"

const secret = "whsec_test"
const fake = new FakeStripe({ app: billingConfig.app })
const prices = fake.addCatalog(billingConfig)
const billing = createBilling({ db, stripe: fake.client(), webhookSecret: secret, config: billingConfig })
mock.module("@/lib/billing", () => ({ billingConfig, getBilling: () => billing }))

// Imported after the mock, so they use the fake.
const { POST } = await import("@/app/api/billing/webhook/route")
const { recordUsage } = await import("@/lib/usage")
const { default: CheckoutSuccessPage } = await import("@/app/billing/[accountId]/success/page")

const now = new Date()
const month = (offset: number) => Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1) / 1000

test("a paid subscription gives the account its plan, and usage above it reaches Stripe", async () => {
  const subscription = fake.putSubscription({
    id: "sub_test",
    customer: "cus_test",
    status: "active",
    priceIds: [prices.pro, prices.overage],
    metadata: { subject_id: "901" },
    periodStart: month(0),
    periodEnd: month(1),
  })
  const event = stripeEvent("customer.subscription.created", subscription)
  const response = await POST(await signedWebhookRequest(event, { secret }))
  expect(response.status).toBe(200)

  const entitlement = await billing.getEntitlement("901")
  expect(entitlement).toMatchObject({ plan: "pro", paid: true, allowance: 250 })

  await recordUsage({ runId: "run_test", accountId: 901, credits: 260, receivedAt: now }, entitlement)
  await billing.reportPendingUsage()
  expect(fake.meterEvents).toMatchObject([
    { event_name: "okm_credits", identifier: "oktomerge:run_test", payload: { stripe_customer_id: "cus_test", value: "10" } },
  ])
})

test("the success page says so when the Checkout belongs to another account", async () => {
  await db.insert(accounts).values({ id: 904, login: "visitor" })
  const session = await billing.createCheckoutSession({ subjectId: "903", plan: "pro", successUrl: "https://example.com", cancelUrl: "https://example.com" })
  const page = await CheckoutSuccessPage({
    params: Promise.resolve({ accountId: "904" }),
    searchParams: Promise.resolve({ session_id: session.id }),
  })
  expect(renderToStaticMarkup(page)).toContain("could not connect your subscription")
})

test("the billing page's portal button fails the way the app expects without a customer", async () => {
  await expect(billing.createPortalSession({ subjectId: "902", returnUrl: "https://example.com" })).rejects.toMatchObject({
    name: "NoCustomerError",
  })
})

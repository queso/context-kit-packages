"use server"

import { AlreadySubscribedError, PlanChangeError, UnpaidInvoiceError } from "@context-kit/billing"
import { redirect } from "next/navigation"
import { requireAccountAdmin } from "@/lib/auth" // your own check
import { getBilling } from "@/lib/billing"
import { creditsUsed } from "@/lib/usage"

const billingUrl = (accountId: number) => `${process.env.SITE_URL}/billing/${accountId}`

export async function startCheckout(formData: FormData) {
  const account = await requireAccountAdmin(formData.get("accountId"))
  let target: string
  try {
    const session = await getBilling().createCheckoutSession({
      subjectId: String(account.id),
      plan: String(formData.get("plan")),
      successUrl: `${billingUrl(account.id)}/success?session_id={CHECKOUT_SESSION_ID}`,
      cancelUrl: billingUrl(account.id),
      customer: { name: account.login },
    })
    target = session.url
  } catch (error) {
    if (error instanceof AlreadySubscribedError) target = `${billingUrl(account.id)}?notice=already_subscribed`
    // Left over from a subscription that ended unpaid. It is paid on Stripe's invoice page.
    else if (error instanceof UnpaidInvoiceError) target = error.url ?? `${billingUrl(account.id)}?notice=unpaid_invoice`
    else throw error
  }
  redirect(target)
}

export async function openPortal(formData: FormData) {
  const account = await requireAccountAdmin(formData.get("accountId"))
  const { url } = await getBilling().createPortalSession({
    subjectId: String(account.id),
    returnUrl: billingUrl(account.id),
  })
  redirect(url)
}

export async function changePlan(formData: FormData) {
  const account = await requireAccountAdmin(formData.get("accountId"))
  const billing = getBilling()
  const subjectId = String(account.id)
  const plan = String(formData.get("plan"))

  // A downgrade gives money back for the days left, so it must not follow use of the larger allowance.
  const allowance = billing.config.plans[plan]?.includedUnits
  const { includedUnits } = await billing.getEntitlement(subjectId)
  if (allowance !== undefined && allowance < includedUnits && (await creditsUsed(account.id, new Date())) > allowance) {
    redirect(`${billingUrl(account.id)}?notice=downgrade_after_use`)
  }

  let notice = "plan_changed"
  try {
    await billing.changePlan({ subjectId, plan })
  } catch (error) {
    if (!(error instanceof PlanChangeError)) throw error
    notice = error.reason
  }
  redirect(`${billingUrl(account.id)}?notice=${notice}`)
}

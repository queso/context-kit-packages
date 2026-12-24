"use server"

import { AlreadySubscribedError, PlanChangeError } from "@context-kit/billing"
import { redirect } from "next/navigation"
import { requireAccountAdmin } from "@/lib/auth" // your own check
import { getBilling } from "@/lib/billing"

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
    if (!(error instanceof AlreadySubscribedError)) throw error
    target = `${billingUrl(account.id)}?notice=already_subscribed`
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
  let notice = "plan_changed"
  try {
    await getBilling().changePlan({ subjectId: String(account.id), plan: String(formData.get("plan")) })
  } catch (error) {
    if (!(error instanceof PlanChangeError)) throw error
    notice = error.reason
  }
  redirect(`${billingUrl(account.id)}?notice=${notice}`)
}

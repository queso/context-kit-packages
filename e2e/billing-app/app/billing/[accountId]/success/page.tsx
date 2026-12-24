import { redirect } from "next/navigation"
import { requireAccountAdmin } from "@/lib/auth"
import { getBilling } from "@/lib/billing"

export default async function CheckoutSuccessPage(props: {
  params: Promise<{ accountId: string }>
  searchParams: Promise<{ session_id?: string }>
}) {
  const account = await requireAccountAdmin((await props.params).accountId)
  const { session_id: sessionId } = await props.searchParams
  const synced = sessionId ? await getBilling().completeCheckout(sessionId, { subjectId: String(account.id) }) : null
  if (synced?.outcome === "synced") redirect(`/billing/${account.id}`)
  // The subscription exists, but its metadata in Stripe names another account, so it was not stored.
  if (synced) return <p>We could not connect your subscription to this account. Please contact us.</p>
  return <p>Your payment is still being processed. Your plan starts as soon as it goes through.</p>
}

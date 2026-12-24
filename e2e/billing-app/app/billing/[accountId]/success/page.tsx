import { redirect } from "next/navigation"
import { requireAccountAdmin } from "@/lib/auth"
import { getBilling } from "@/lib/billing"

export default async function CheckoutSuccessPage(props: {
  params: Promise<{ accountId: string }>
  searchParams: Promise<{ session_id?: string }>
}) {
  const account = await requireAccountAdmin((await props.params).accountId)
  const { session_id: sessionId } = await props.searchParams
  const synced = sessionId && (await getBilling().completeCheckout(sessionId, { subjectId: String(account.id) }))
  if (synced) redirect(`/billing/${account.id}`)
  return <p>Your payment is still being processed. Your plan starts as soon as it goes through.</p>
}

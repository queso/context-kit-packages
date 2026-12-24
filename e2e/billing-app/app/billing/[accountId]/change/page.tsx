import { PlanChangeError } from "@context-kit/billing"
import { redirect } from "next/navigation"
import { changePlan } from "@/app/billing/actions"
import { requireAccountAdmin } from "@/lib/auth"
import { getBilling } from "@/lib/billing"
import { creditsUsed } from "@/lib/usage"

export default async function ChangePlanPage(props: {
  params: Promise<{ accountId: string }>
  searchParams: Promise<{ plan?: string }>
}) {
  const account = await requireAccountAdmin((await props.params).accountId)
  const { plan = "" } = await props.searchParams
  const unitsUsed = await creditsUsed(account.id, new Date())
  const preview = await getBilling()
    .previewPlanChange({ subjectId: String(account.id), plan, unitsUsed })
    .catch((error: unknown) => {
      if (error instanceof PlanChangeError) return error
      throw error
    })
  if (preview instanceof PlanChangeError) redirect(`/billing/${account.id}?notice=${preview.reason}`)

  const amount = new Intl.NumberFormat("en-US", { style: "currency", currency: preview.currency })
  return (
    <form action={changePlan}>
      <p>
        Change from {preview.fromPlan} to {preview.toPlan} now. Your next invoice changes by{" "}
        {amount.format(preview.prorationAmount / 100)} for the rest of this month, and you
        have {preview.allowance} credits this month, of which {unitsUsed} are used, not counting overage.
      </p>
      <input type="hidden" name="accountId" value={account.id} />
      <button name="plan" value={preview.toPlan}>
        Confirm
      </button>
    </form>
  )
}

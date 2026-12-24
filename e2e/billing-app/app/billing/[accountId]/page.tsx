import Link from "next/link"
import { openPortal, startCheckout } from "@/app/billing/actions"
import { requireAccountAdmin } from "@/lib/auth"
import { getBilling } from "@/lib/billing"

const day = (date: Date | null) => date?.toISOString().slice(0, 10)

/** What the actions and the change page put in `?notice=`. */
const notices = new Map([
  ["plan_changed", "Your plan has been changed."],
  ["current_plan", "You are already on that plan."],
  ["already_subscribed", "You already have a subscription. Change its plan instead."],
  ["unpaid_invoice", "Pay your open invoice before you subscribe again."],
  ["allowance_used", "You have used more this month than you would have after that change. You can change to it next month."],
  ["no_active_subscription", "The plan can only be changed while the subscription is active."],
  ["unsupported_subscription", "This subscription cannot be changed here. Please contact us."],
  ["unknown_plan", "That plan does not exist."],
])

export default async function BillingPage(props: {
  params: Promise<{ accountId: string }>
  searchParams: Promise<{ notice?: string }>
}) {
  const account = await requireAccountAdmin((await props.params).accountId)
  const notice = notices.get((await props.searchParams).notice ?? "")
  const billing = getBilling()
  const status = await billing.getBillingStatus(String(account.id))
  // Without a subscription, or after one that ended, a plan starts with Checkout.
  const checkout = status.status === null || ["canceled", "incomplete_expired"].includes(status.status)
  // An active one is changed in place. Any other one, such as past_due, has to be put right first.
  const change = status.status === "active" || status.status === "trialing"

  return (
    <main>
      {notice && <p role="status">{notice}</p>}
      <p>
        Plan: {status.plan ?? "none"}, {status.includedUnits} credits a month
      </p>
      {status.plan !== null && status.allowance !== status.includedUnits && (
        <p>This month: {status.allowance} credits, because your plan started or changed during the month.</p>
      )}
      {status.inGracePeriod && <p>Payment failed. The plan stops on {day(status.graceEndsAt)}.</p>}
      {status.cancelAt && <p>Ends on {day(status.cancelAt)}.</p>}

      {!checkout && !change && <p>Your subscription needs attention before you can change plans. Check your card and invoices below.</p>}

      {Object.entries(billing.config.plans)
        .filter(([plan, { priceLookupKey }]) => plan !== status.plan && priceLookupKey && (checkout || change))
        .map(([plan]) =>
          change ? (
            <Link key={plan} href={`/billing/${account.id}/change?plan=${plan}`}>
              Change to {plan}
            </Link>
          ) : (
            <form key={plan} action={startCheckout}>
              <input type="hidden" name="accountId" value={account.id} />
              <button name="plan" value={plan}>
                Choose {plan}
              </button>
            </form>
          )
        )}

      {status.status !== null && (
        <form action={openPortal}>
          <input type="hidden" name="accountId" value={account.id} />
          <button>Card, invoices and cancellation</button>
        </form>
      )}
    </main>
  )
}

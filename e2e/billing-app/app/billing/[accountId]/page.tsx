import Link from "next/link"
import { openPortal, startCheckout } from "@/app/billing/actions"
import { requireAccountAdmin } from "@/lib/auth"
import { getBilling } from "@/lib/billing"

const day = (date: Date | null) => date?.toISOString().slice(0, 10)

export default async function BillingPage({ params }: { params: Promise<{ accountId: string }> }) {
  const account = await requireAccountAdmin((await params).accountId)
  const billing = getBilling()
  const status = await billing.getBillingStatus(String(account.id))
  // A canceled or never finished subscription needs a new Checkout. Any other one is changed in place.
  const subscribed = status.status !== null && !["canceled", "incomplete_expired"].includes(status.status)

  return (
    <main>
      <p>
        Plan: {status.plan ?? "none"}, {status.includedUnits} credits a month
      </p>
      {status.inGracePeriod && <p>Payment failed. The plan stops on {day(status.graceEndsAt)}.</p>}
      {status.cancelAt && <p>Ends on {day(status.cancelAt)}.</p>}

      {Object.keys(billing.config.plans)
        .filter((plan) => plan !== status.plan)
        .map((plan) =>
          subscribed ? (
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

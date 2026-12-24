# @context-kit/billing

Stripe billing for Next.js App Router apps on Postgres and Drizzle: subscriptions through hosted Checkout, the Customer Portal, webhooks that keep a local copy of each subscription, a plan-gating read, and metered overage reported to a Stripe Billing Meter exactly once per usage record.

The design, with the Stripe documentation it relies on, is in [issue #7](https://github.com/queso/context-kit-packages/issues/7).

## Model

- **Subject.** The package bills a *subject*: an opaque string id (printable ASCII) the app chooses for whatever pays (a team, an org, a GitHub account). It has no notion of users. Deciding whether the signed-in person may act for a subject is the app's job, inside every Server Action.
- **Plans.** Stripe holds products and amounts. The app's config maps each plan to a price `lookup_key` and the units it includes per period.
- **Overage.** One metered per-unit price, shared by every plan, fed by a Billing Meter. The app decides how much of each usage record is above the allowance (`computeOverage`) and enqueues it; a reporter sends it to Stripe.
- **State.** Webhooks never apply their payload. Each event names an object; the package fetches it from Stripe and replaces the stored row, so repeated and out-of-order deliveries converge on Stripe's current state. A stored row has a version, and a fetched state is only written if the version is still the one read before the fetch. Otherwise Stripe is asked again, so two concurrent deliveries cannot leave the older state stored.
- **App.** Everything the package creates in Stripe carries the config's `app` in its metadata. What does not carry it belongs to something else in the account and is left alone, see [Several apps in one Stripe account](#several-apps-in-one-stripe-account).
- **Subject of a subscription.** The `billing_customer` mapping decides it; the subscription's `metadata.subject_id` is only a fallback for a customer not mapped yet. If the two disagree, the event is flagged `subject_mismatch` and a new subscription is not stored. One that was stored before keeps its subject and still follows Stripe, so a cancellation ends the plan. An event whose subject is not known yet is answered with 500 and left unprocessed, so Stripe retries it once the customer is mapped.

Stripe API version: `2026-12-16.endive`, pinned to match stripe-node 23.4.0.

## Adding billing to a Next.js app

Follow the steps in order. The code is the app in [`e2e/billing-app`](https://github.com/queso/context-kit-packages/tree/main/e2e/billing-app), which CI installs, migrates, typechecks, builds and runs with Next.js 16.4.6, TypeScript 7.0, Drizzle 0.45.3 and Postgres. Its subject is an account in the app's `accounts` table.

You need Next.js with the App Router, Postgres, Drizzle, and a Stripe sandbox. The Stripe account may be shared with other products, see [Several apps in one Stripe account](#several-apps-in-one-stripe-account). The account owner's part is listed in [What the account owner creates in Stripe](#what-the-account-owner-creates-in-stripe).

### Step 1. Install

```bash
bun add https://github.com/queso/context-kit-packages/releases/download/billing-v0.1.0/context-kit-billing-0.1.0.tgz
```

Each release attaches a tarball to a [GitHub release](https://github.com/queso/context-kit-packages/releases). The package is not on npm, so `bun add @context-kit/billing` does not work. To install a different version, change both version numbers in the URL.

Peer dependency: `drizzle-orm` ^0.45.2, the same range as `@context-kit/auth`. Postgres only. Keep a single copy of `drizzle-orm` in your app: the package's tables must come from the same `drizzle-orm` your app's `db` was built with, or they do not typecheck against it.

### Step 2. Set the environment variables

| Name | Value |
|------|-------|
| `STRIPE_SECRET_KEY` | the app's restricted key (`rk_...`), see [Restricted keys](#restricted-keys) |
| `STRIPE_WEBHOOK_SECRET` | signing secret (`whsec_...`) of the first webhook destination, from step 6 |
| `STRIPE_METER_ERROR_WEBHOOK_SECRET` | signing secret of the second webhook destination, from step 6 |
| `SITE_URL` | the app's own origin, without a trailing slash |
| `CRON_SECRET` | a random string the scheduler sends, used in steps 10 and 11 |

One database pairs with one Stripe mode. `billing_customer` keys on the subject alone, so sandbox and live data must not share a database.

### Step 3. Add the tables

Re-export the package's tables from your Drizzle schema, then generate and apply a migration the way your app already does:

```ts
// db/schema.ts (or db/schema/postgres.ts)
export * from "@context-kit/billing/schema/postgres"
```

```bash
bunx drizzle-kit generate
bunx drizzle-kit migrate
```

Your app owns the migration history. A package upgrade that changes a table shows up as a generated migration.

| Table | Holds |
|-------|-------|
| `billing_customer` | subject to Stripe Customer |
| `billing_subscription` | last fetched state of each subscription |
| `billing_webhook_event` | every delivered event id, so repeats are skipped |
| `billing_usage_report` | the meter-event outbox, one row per usage record |

### Step 4. Configure

```ts
// lib/billing.ts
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
```

The instance is made on first use because `next build` loads every route, and a build usually has no Stripe key. `createBilling` validates the config and throws on a bad plan table. It also reads the plan keys, so `plan` in every result has the type `"pro" | "team" | "fleet" | null`.

`app` is a short name for your app (1 to 32 lowercase letters, digits, `-` or `_`). Start your lookup keys and the meter event name with a prefix of your own, like `okm_` here: Stripe keeps those names per account.

`onError` gets every failure in the webhook handler and the usage job, see [Errors in your logger](#errors-in-your-logger).

`fallbackPlan: null` means there is no free tier: a subject without a qualifying subscription has no plan and no included units. An app with a free tier names it instead. That plan has no price, because nobody pays for it:

```ts
plans: { free: { includedUnits: 50 }, pro: { includedUnits: 250, priceLookupKey: "..." } },
fallbackPlan: "free",
```

### Step 5. Create the catalog in Stripe

```ts
// scripts/stripe-bootstrap.ts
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
```

Run it once per sandbox and once in live mode, with a key that has the bootstrap permissions in [Restricted keys](#restricted-keys):

```bash
STRIPE_SECRET_KEY=rk_test_... bun scripts/stripe-bootstrap.ts
```

It creates the meter, the products, the prices and the Customer Portal configuration. It finds existing ones by event name, lookup key and metadata, so running it again creates nothing. If an amount in the script differs from the price in Stripe, it stops: see [Price changes](#price-changes).

### Step 6. Receive webhooks

```ts
// app/api/billing/webhook/route.ts
import { getBilling } from "@/lib/billing"

export async function POST(request: Request) {
  return getBilling().webhookHandler(request)
}
```

The app's database pool can be small: see [Database connections](#database-connections).

The handler reads the raw body with `request.text()`, as signature verification requires. Do not put sign-in checks in front of this route.

In Stripe, create two webhook destinations (Workbench, Webhooks). Both send to `https://<your app>/api/billing/webhook`. Each has its own signing secret. When `STRIPE_SECRET_KEY` is of the other mode (sandbox or live), the route answers 500, so Stripe sends the event again after the key is fixed.

**Destination 1**, for `STRIPE_WEBHOOK_SECRET`: payload style *Snapshot*, API version `2026-12-16.endive`, with exactly these events:

```
checkout.session.completed
checkout.session.async_payment_succeeded
customer.subscription.created
customer.subscription.updated
customer.subscription.deleted
customer.subscription.paused
customer.subscription.resumed
invoice.paid
invoice.payment_failed
```

**Destination 2**, for `STRIPE_METER_ERROR_WEBHOOK_SECRET`: payload style *Thin*, with exactly these events:

```
v1.billing.meter.error_report_triggered
v1.billing.meter.no_meter_found
```

Stripe has the two meter events only as thin events, which is why they need a destination of their own. Stripe's documentation does not say whether two destinations may have the same URL. If the second one is refused, add a query string to its URL, for example `/api/billing/webhook?source=meter`. The route is the same.

### Step 7. Add the Server Actions

A Server Action can be called by a direct POST, so each one checks that the signed-in person may manage this account's billing. `redirect` works by throwing, so it is called after the `try/catch`.

```ts
// app/billing/actions.ts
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
  const plan = String(formData.get("plan"))
  const unitsUsed = await creditsUsed(account.id, new Date())
  let notice = "plan_changed"
  try {
    await getBilling().changePlan({ subjectId: String(account.id), plan, unitsUsed })
  } catch (error) {
    if (!(error instanceof PlanChangeError)) throw error
    notice = error.reason
  }
  redirect(`${billingUrl(account.id)}?notice=${notice}`)
}
```

`changePlan` refuses a downgrade as `allowance_used` when the account has used more this month than it would then have paid for. `unitsUsed` is what the account took from its allowance this month. It comes from your ledger, which the package cannot see. The [allowance of a partial month](#allowance-of-a-partial-month) alone does not cover this: a customer could use the whole allowance of the largest plan on the 1st, move back an hour later and get nearly the whole fee credited.

`requireAccountAdmin` is your own function. It returns the account, or stops the request when the visitor is not signed in or is not an admin of it.

### Step 8. Add the pages

The billing page reads the local tables only:

```tsx
// app/billing/[accountId]/page.tsx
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
```

Plan changes are offered only while the subscription is `active` or `trialing`. With an overdue payment the page leaves the portal button, where the customer can pay.

The plan change page shows the price before the customer confirms:

```tsx
// app/billing/[accountId]/change/page.tsx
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
```

The success page stores the new subscription itself, because the webhook can arrive after the customer does. Both run the same sync, so the order does not matter:

```tsx
// app/billing/[accountId]/success/page.tsx
import { CheckoutSessionMismatchError } from "@context-kit/billing"
import { redirect } from "next/navigation"
import { requireAccountAdmin } from "@/lib/auth"
import { getBilling } from "@/lib/billing"

export default async function CheckoutSuccessPage(props: {
  params: Promise<{ accountId: string }>
  searchParams: Promise<{ session_id?: string }>
}) {
  const account = await requireAccountAdmin((await props.params).accountId)
  const { session_id: sessionId } = await props.searchParams
  const result = sessionId
    ? await getBilling()
        .completeCheckout(sessionId, { subjectId: String(account.id) })
        .catch((error: unknown) => {
          // The session in the URL belongs to another account.
          if (error instanceof CheckoutSessionMismatchError) return { outcome: "other_account" as const }
          throw error
        })
    : null
  if (result?.outcome === "synced") redirect(`/billing/${account.id}`)
  // Or the subscription exists, but its metadata in Stripe names another account, so it was not stored.
  if (result) return <p>We could not connect your subscription to this account. Please contact us.</p>
  return <p>Your payment is still being processed. Your plan starts as soon as it goes through.</p>
}
```

### Step 9. Gate work on the plan

Ask before starting new work. This reads the local tables, never Stripe:

```ts
const entitlement = await getBilling().getEntitlement(String(account.id))
if (entitlement.plan === null) return deny("Choose a plan to run reviews", entitlement.reason)
// entitlement.allowance is what the account can use this month before overage starts.
// Compare it with creditsUsed() from step 10.
```

Compare usage with `allowance`, not with `includedUnits`. They differ in a month in which the plan started, changed or ended, see [Allowance of a partial month](#allowance-of-a-partial-month).

Store `paid` and `allowance` with the run on your server, for step 10. When the plan has ended by the time the run finishes, or a new month has begun, the run is billed under the stored values. Otherwise the current allowance applies.

A spending cap and any trial or launch grant live in the app, next to this check. The rules are in [Which plan applies](#which-plan-applies).

### Step 10. Record usage and report overage

Enqueue the overage in the transaction that writes your own usage record, so both commit or neither does:

```ts
// lib/usage.ts
import { type BillingDb, computeOverage, type Entitlement } from "@context-kit/billing"
import { and, eq, gte, lt, ne, sql, sum } from "drizzle-orm"
import { db } from "@/db"
import { usageRecords } from "@/db/schema"
import { getBilling } from "@/lib/billing"

const month = (date: Date) => Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1)

/**
 * Credits an account has taken from its allowance in the UTC calendar month of `at`, leaving out one run if given.
 * Credits billed as overage are paid for separately, so they do not count.
 */
export async function creditsUsed(accountId: number, at: Date, exceptRunId = "", tx: BillingDb = db) {
  const monthStart = new Date(month(at))
  const monthEnd = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1))
  const [total] = await tx
    .select({ credits: sum(usageRecords.credits) })
    .from(usageRecords)
    .where(
      and(
        eq(usageRecords.accountId, accountId),
        gte(usageRecords.receivedAt, monthStart),
        lt(usageRecords.receivedAt, monthEnd),
        ne(usageRecords.runId, exceptRunId)
      )
    )
  const overage = await getBilling().getOverage(String(accountId), at, tx)
  return Math.max(0, Number(total?.credits ?? 0) - overage)
}

/** `admitted` is the entitlement from when the run was let in. Store it with the run. */
export async function recordUsage(
  run: typeof usageRecords.$inferInsert,
  admitted: Pick<Entitlement, "paid" | "allowance">
) {
  const billing = getBilling()
  const subjectId = String(run.accountId)
  await db.transaction(async (tx) => {
    // One run at a time per account, so two concurrent runs cannot read the same total.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`usage:${subjectId}`}))`)
    const inserted = await tx.insert(usageRecords).values(run).onConflictDoNothing().returning()
    if (inserted.length === 0) return // this run is already recorded

    // The current allowance applies. The one that let the run in applies when the plan has ended since, or when the run belongs to an earlier month.
    const current = await billing.getEntitlement(subjectId, tx)
    const thisMonth = month(run.receivedAt) === month(new Date())
    const { paid, allowance } = current.paid && thisMonth ? current : admitted

    const usedBefore = await creditsUsed(run.accountId, run.receivedAt, run.runId, tx)
    const overage = paid ? computeOverage({ allowance, usedBefore, units: run.credits }) : 0
    await billing.enqueueUsage({ sourceId: run.runId, subjectId, value: overage, occurredAt: run.receivedAt }, tx)
  })
}
```

- `creditsUsed` takes off the credits already billed as overage (`getOverage`). Overage rows that ended as `failed` or `late` are not billed, so those credits stay in. Without that, a customer with overage who upgrades would be billed overage for the credits the upgrade adds.
- `usageRecords` is the app's own ledger table, with one row per run and the run id as primary key.
- The month is the UTC calendar month, which is Stripe's billing period for subscriptions this package creates.
- Credits paid for by a trial or launch grant are not part of the plan's allowance. Leave them out of `usedBefore`, `units` and the `unitsUsed` of a plan change.
- `sourceId` must be unique across all subjects, printable ASCII, and at most 500 characters. An id that a customer can choose needs the subject in front of it.

Then send what is enqueued. Call this route every minute from your scheduler (Vercel Cron, a Kubernetes CronJob, or any other that can send a header) with `Authorization: Bearer <CRON_SECRET>`:

```ts
// app/api/cron/billing-usage/route.ts
import { timingSafeEqual } from "node:crypto"
import { getBilling } from "@/lib/billing"

function fromScheduler(request: Request) {
  const secret = process.env.CRON_SECRET
  if (!secret) return false
  const expected = Buffer.from(`Bearer ${secret}`)
  const given = Buffer.from(request.headers.get("authorization") ?? "")
  // Takes the same time wherever the two differ. timingSafeEqual throws on buffers of different lengths.
  return given.length === expected.length && timingSafeEqual(given, expected)
}

export async function GET(request: Request) {
  if (!fromScheduler(request)) {
    return new Response("Unauthorized", { status: 401 })
  }
  // An error answers 500, so the scheduler reports it.
  return Response.json(await getBilling().reportPendingUsage())
}
```

It throws when something no single row can fix stops reporting, such as a rejected key or a missing meter. **Make a failed run of this job alert a person**, because usage that is not reported before its invoice finalizes is never billed. See [Usage reporting](#usage-reporting).

### Step 11. Repair on a schedule

Add a second route, `app/api/cron/billing-reconcile/route.ts`, that is the same except for its last line:

```ts
return Response.json(await getBilling().reconcile())
```

Run it once a night. It fetches every customer's subscriptions again and replaces the stored rows, which repairs anything a lost webhook left behind. A customer that fails does not stop the others. The run then ends with a `ReconcileError` that names it.

Alert on usage that was not billed, for example from the same job:

```sql
select source_id, last_error from billing_usage_report where status in ('failed', 'needs_review', 'late');
select stripe_event_id, type, last_error from billing_webhook_event where last_error is not null;
```

`onError` gets the same failures as they happen. In the second query, `subject_mismatch` means that someone may be paying for a plan they do not have. `resource_missing` is an object deleted in Stripe.

### Step 12. Check the Stripe settings

These are account settings that Stripe's API does not cover, so they are set by hand in the sandbox and again in live mode.

| Setting | Where | Value |
|---------|-------|-------|
| Invoice finalization grace period | [Settings, Billing, Invoices](https://dashboard.stripe.com/settings/billing/invoice): "Invoice finalization grace period", edit the "Account default" row | 24 hours. Stripe's default is 1 hour and the maximum is 72. Usage reported after an invoice finalizes is never billed. `invoiceGraceHours` in the config is one hour less, because Stripe processes usage after accepting it |
| After the last failed retry | [Billing, Revenue recovery, Retries](https://dashboard.stripe.com/revenue_recovery/retries) | Cancel the subscription. The customer can then go through Checkout again, after paying the open invoice: `createCheckoutSession` throws `UnpaidInvoiceError` until it is paid, voided or marked uncollectible. The overage of the month in which Stripe cancels is lost, see [Immediate cancellation](#immediate-cancellation). "Mark unpaid" keeps that overage on draft invoices, which someone then has to finalize by hand. The package handles both, and "leave past due" |
| Limit customers to one subscription | [Settings, Checkout](https://dashboard.stripe.com/settings/checkout#subscriptions) | On. It is a second guard next to the package's own. Stripe sends such a customer to the login link of the *default* portal, so that link has to be active ([docs](https://docs.stripe.com/payments/checkout/limit-subscriptions)) |

`gracePeriodDays` in the config decides when an overdue subject loses the plan. Keep it no longer than Stripe's retry schedule, since a canceled subscription ends the plan at once.

### Step 13. Test your own wiring

`@context-kit/billing/testing` has the fake Stripe the package's own tests use. It keeps state in memory and is reached through the real Stripe client, so your routes and ledger run as they do in production, without a key. The main entry does not import it, so it is not in your build.

```ts
// tests/billing.test.ts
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
```

Run it with `bun test` and a database that has your migrations. Bun keeps a module mock for the test files that run after it in the same process.

| Export | What it does |
|--------|--------------|
| `FakeStripe` | `client()` for `createBilling`, `addCatalog(config)`, `putCustomer`, `putSubscription`, `completeCheckoutSession`, `failNext` to make a request fail, `requests` with everything that was sent, and `now`, the clock for prorations. It starts at the current time, so set it when your periods are fixed dates |
| `stripeEvent(type, object)` | a snapshot event about an object |
| `signedWebhookRequest(event, { secret })` | the signed `Request` for your webhook route |
| `testConfig`, `noFreePlanConfig` | small valid configs, with and without a free plan |

The fake answers the requests the package makes, and 404 to any other. It shows what your app does with Stripe's answers. It does not prove what Stripe answers, so do step 14 as well.

### Step 14. Try it in the sandbox

1. Subscribe with card `4242 4242 4242 4242`. The success page redirects to the billing page, which shows the plan.
2. Record usage above the allowance and run the usage job. The row in `billing_usage_report` becomes `sent`, and the meter in Stripe shows the units.
3. Change the plan and look at the customer's upcoming invoice in Stripe.
4. Cancel in the portal. The billing page shows the end date.

## What the account owner creates in Stripe

Do this in a sandbox first, then again in live mode.

1. The activated Stripe account, with business details and a bank account (live mode only).
2. Two restricted keys, one for the app and one for the bootstrap script, with the permissions below.
3. A run of `scripts/stripe-bootstrap.ts` with the bootstrap key (step 5). Products, prices, the meter and the portal configuration come from it. Nothing is created by hand.
4. The two webhook destinations and their signing secrets (step 6).
5. The three account settings (step 12).
6. A decision on Stripe Tax before the first live payment. See [Tax](#tax).

### Restricted keys

| Resource | App | Bootstrap script |
|----------|-----|------------------|
| Customers | Write | |
| Checkout Sessions | Write | |
| Customer portal | Write | Write |
| Subscriptions | Write | |
| Invoices (also covers invoice items) | Write | |
| Prices | Read | Write |
| Products | | Write |
| Billing Meters | Read | Write |
| Meter Events | Write | |
| Events | Read | |

The table follows from the API calls the package makes. It has not been checked against Stripe with a real key yet. A missing permission shows up as an error that names it.

## Checkout

- Checkout never starts a Stripe trial: the first charge is made when the customer finishes Checkout. An app that wants a trial without a card gives new subjects a grant in its own ledger. A `trialing` subscription that Stripe produces some other way still counts as the paid plan.
- Subscriptions renew on the 1st of each month at 00:00 UTC (`anchorToMonthStart`, default true), so Stripe's billing period matches a calendar-month usage ledger. The package sets `subscription_data.billing_cycle_anchor_config` (day 1, 00:00 UTC) and Stripe computes the anchor when the subscription is created, including around short months. The first invoice is prorated.
- `createCheckoutSession` throws `AlreadySubscribedError` when the subject has a subscription that is not canceled, and expires the subject's other open Checkout Sessions, so a subject has one open session at a time.
- `ensureCustomer` creates the Stripe customer with only its subject metadata, then applies `name` and `email` with an update.
- It throws `UnpaidInvoiceError` when the customer has an open subscription invoice with an amount due. `err.url` is Stripe's payment page for it. Voiding the invoice in Stripe, or marking it uncollectible, lifts the refusal, so the customer can then subscribe without paying it.
- `completeCheckout` throws `CheckoutSessionMismatchError` when the session belongs to another subject or another app, and returns null while the session is still open.

## Plan changes

The Customer Portal cannot update a subscription that has a metered price, so the app changes plans itself. `previewPlanChange` gives the amount for a confirmation page, and `changePlan` makes the change:

```ts
const preview = await billing.previewPlanChange({ subjectId, plan: "team", unitsUsed });
// { fromPlan: "pro", toPlan: "team", allowance: 500, currency: "usd", prorationAmount: 2500, nextInvoiceTotal: 10400, nextInvoiceAt, subscriptionId }

const { synced } = await billing.changePlan({ subjectId, plan: "team", unitsUsed });
```

- Upgrades and downgrades both apply at once. The unused time on the old plan is credited and the rest of the period on the new plan is charged, both on the next invoice (`proration_behavior: create_prorations`). A customer who upgrades is therefore not charged on the spot.
- Only the price of the plan's item changes. Its quantity, the metered overage item and the renewal date stay as they are.
- **Usage already recorded is not re-rated.** Overage enqueued before an upgrade is still billed, also when the new plan would have included it. After a downgrade, units used before it are not billed again, but every unit after it counts against the smaller allowance.
- `unitsUsed` is the month's usage from the app's ledger, without the units billed as overage (`billing.getOverage(subjectId, new Date())`). A downgrade is refused as `allowance_used` when it is more than the month's allowance after the change, because the money for the larger plan would be given back after its units were used. A run that finishes between reading `unitsUsed` and the change is not counted.
- `prorationAmount` is before tax, in cents, and negative for a downgrade. Stripe prorates by the second, so the billed amount can differ from the preview by a few cents.
- A refused change throws `PlanChangeError` and changes nothing. `err.reason` is `unknown_plan`, `current_plan`, `allowance_used`, `no_active_subscription` (`err.status` says what the subscription is, for example `past_due`), or `unsupported_subscription` (several active subscriptions, metadata that names another subject, a second licensed item, a subscription schedule, or a price with another interval).
- A `past_due` subject has to pay first. A proration assumes the open invoice will be paid, so a downgrade would credit time that was never paid for.
- `synced: false` means Stripe made the change but the local row could not be refreshed. The webhook refreshes it.
- A subscription that is set to cancel at the end of its period still cancels after a plan change, and Stripe collects the prorations then.

## Customer Portal

The configuration `bootstrapCatalog` makes lets a customer change the payment method, read invoices and cancel at the end of the period. Plan changes and pausing are off: the portal cannot change a subscription that has a metered price, and a paused subscription has no plan. `createPortalSession` finds this configuration by its `context_kit_billing` metadata, whose value is the config's `app`. It throws `CatalogError` if `bootstrapCatalog` has not been run in that mode, and `NoCustomerError` for a subject that never went through Checkout. Pass `configuration` to use another one.

Stripe's Dashboard edits only the account's default portal configuration, so change this one in code: a run of `bootstrapCatalog` sets the features back and applies new `portal` texts. Leaving a text out does not clear one that was set before.

## Price changes

Create the new price with `transfer_lookup_key: true`, and in its metadata `plan_key` set to the plan and `context_kit_billing` set to your `app`. New checkouts use it at once; existing subscribers keep their price until you migrate them. The plan key in metadata keeps old prices recognisable. Then put the new amount in the bootstrap script. `bootstrapCatalog` never changes a price. It throws when the amount or currency in the catalog differs from the price in Stripe, and when a price does not renew monthly.

## Several apps in one Stripe account

Several apps can use one account, with this package or without it. Stripe sends every webhook destination the events of the whole account, so each app has to tell its own objects from the rest. The package does that with the config's `app`: it writes `context_kit_billing: <app>` to the metadata of every customer, Checkout Session, subscription, product, price and portal configuration it creates.

- **Webhooks.** An event about an object without this app's value is answered 200, stored with `outcome = 'ignored'` in `billing_webhook_event`, and never retried. Nothing is asked of Stripe when the event itself carries the metadata. An object with this app's value whose subject is not known yet still answers 500, so Stripe retries it.
- **`reconcile`, Checkout and plan changes** skip the subscriptions, customers and open sessions of other apps.
- **Usage.** The identifier of a meter event starts with the app, because Stripe refuses a repeated identifier within an account and two apps can both have a run 42. A report about another app's meter is ignored. A `no_meter_found` report covers the whole account and lists only samples, so its other errors are counted as possibly this app's.
- **The catalog.** Lookup keys and the meter event name have to be different for each app, so start them with a prefix of the app's own. `bootstrapCatalog` and Checkout throw `CatalogError` instead of using a price, product or meter of another app. A price without the metadata, such as one made by hand, is accepted.

Two things to know:

- **A subscription made by hand** in the Dashboard is ignored until its metadata has `context_kit_billing` set to your `app` and `subject_id` set to the subject.
- **A subscription that is already stored** keeps following Stripe when someone removes the metadata, so its cancellation is not missed.

Each app needs its own webhook destinations, its own restricted keys and its own database. The [account settings](#step-12-check-the-stripe-settings) are shared: the invoice grace period, the retry rules and the limit of one subscription per customer apply to every product in the account.

## Tax

Prices are created without `tax_behavior`, so Stripe Tax can be turned on later without replacing them. `automaticTax: true` in the config turns it on in Checkout, which then also collects the billing address and tax ids. Set up Stripe Tax in the account first.

## Which plan applies

`getEntitlement` is the read for gating:

```ts
const ent = await billing.getEntitlement(String(account.id));
// { plan: "pro", includedUnits: 250, allowance: 250, paid: true, reason: "subscription", subscription: { status, currentPeriodStart, currentPeriodEnd, graceEndsAt, ... } }
```

It reads only the local tables, never Stripe. Rules:

| Subscription status | Plan |
|---------------------|--------|
| `active`, `trialing` | the paid plan |
| `past_due` | the paid plan until `graceEndsAt` (oldest unpaid invoice finalized + `gracePeriodDays`; a renewal while past due does not restart it, and a paid later invoice starts a new stretch), then the fallback plan |
| `unpaid`, `canceled`, `incomplete`, `incomplete_expired`, `paused`, none | the fallback plan |

With `fallbackPlan: null` there is no fallback plan. The answer is then `{ plan: null, includedUnits: 0, allowance, paid: false, reason }`, and `reason` says why: `no_subscription`, `inactive`, `grace_expired`, or `unknown_plan` for a live subscription whose price is not in the config. The type is a union, so `if (ent.plan === null)` narrows to `NoPlanEntitlement`:

```ts
if (ent.plan === null) return deny("Choose a plan to run reviews", ent.reason);
```

Inside a transaction, pass it as the second argument, as `recordUsage` in the guide does: `billing.getEntitlement(id, tx)`. Without it the read takes a second connection from the pool while the transaction holds the first. When every connection is held that way, all of them wait for ever. `getBillingStatus` takes the same argument.

**The billing page.** `getBillingStatus` returns the same answer in one flat object, with the dates the page shows. It also reads only the local tables:

```ts
const status = await billing.getBillingStatus(String(account.id));
// { plan: "pro", includedUnits: 250, allowance: 250, paid: true, reason: "grace", status: "past_due", currentPeriodStart, currentPeriodEnd,
//   cancelAt: null, inGracePeriod: true, graceEndsAt }
```

`cancelAt` is set for every scheduled cancellation. Stripe describes one with `cancel_at`, `cancel_at_period_end` or both, depending on the [billing mode](https://docs.stripe.com/billing/subscriptions/billing-mode/compare) of the subscription. With `cancel_at_period_end` alone it is the end of the period.

`plan` is null when no plan applies, and `status` is null when the subject never subscribed. For a canceled subscription, the period dates are those of its last period. Usage totals are not in it: they are in your own ledger.

The answer is about new work only. The package never stops work already running; gate new runs on `getEntitlement` and let running ones finish.

With Cache Components on, do not wrap `getEntitlement` in `"use cache"` without the subject id as an argument and a tag you invalidate from the webhook; uncached reads are per request and cannot leak between accounts.

### Allowance of a partial month

Stripe prorates the price by time, so the allowance is prorated the same way. `includedUnits` is what the plan includes in a full month. `allowance` is what the subject has in the current UTC calendar month: the included units of every plan it held, each multiplied by the share of the month it was held, added up and rounded down once.

| Month of 31 days | Allowance |
|------------------|-----------|
| Pro (250) all month | 250 |
| Fleet (2,000) from the 31st at 00:00 UTC | 64 |
| Pro, then Fleet from the 16th at 12:00 UTC | 1,125 |
| Fleet, then Pro from the 16th at 12:00 UTC | 1,125 |
| Fleet for 10 days, nothing for 10, Pro for 11 | 733 |

- The current plan is taken to hold until the end of the month, or until `cancelAt` when that is earlier.
- Time without a subscription counts as the fallback plan, or as zero with `fallbackPlan: null`.
- With two subscriptions at once, the larger plan counts.
- When a renewal is unpaid and the grace period is over, or the subscription is `unpaid`, the time since the start of that period does not count. That also holds after Stripe cancels the subscription, whatever becomes of the invoice, unless it is paid. While the subscription still runs, marking the invoice uncollectible makes it `active` in Stripe, and then the period counts.
- After an immediate cancellation, `plan` is null and `allowance` is what the plan earned until then. Gate on `plan`.

`billing_subscription.plan_history` stores the plans and their start times. Where the times come from:

| Change | Time |
|--------|------|
| A subscription starts | `start_date` of the subscription |
| Its plan changes | `period.start` of the proration invoice items Stripe creates for the change. This is the second Stripe bills the change from, also when a webhook is late or `reconcile` finds the change days later. If the key may not read invoice items, it is the time of the sync that sees the change |
| Its plan changes without a proration, for example in the Dashboard with proration turned off | the time of the sync that sees it. Stripe then does not adjust the fee, so a downgrade made this way takes away units that were paid for. Leave proration on |
| It ends | `ended_at`, or the start of its last period when the invoice for that period was not paid |
| It is paused | `status_details.paused.transitioned_at`, or `trial_end` without one |

The history names plans by their key in the config. Do not rename a key: time spent on a plan under its old key would stop counting.

`allowance: "full"` in the config turns this off: every month then has the whole `includedUnits` of the current plan. A customer who joins on the last day of a month pays for one day and gets a month's units.

## Database connections

- **Webhooks, `reconcile` and the usage job** hold no connection while Stripe answers. Each uses one for a few short statements before and after the request. The renewals of the 1st at 00:00 UTC arrive together, and only take turns for those statements.
- **`createCheckoutSession`, `changePlan` and the first `ensureCustomer` of a subject** each hold one connection while Stripe answers, normally about a second. They hold a lock on the subject, so that two clicks cannot start two subscriptions. A webhook about a subscription whose plan is being changed waits for that change, and holds a connection too.

So size the pool for your own queries, plus the number of customers who go through Checkout or change plan in the same second. A pool of 10 is plenty for most apps. One connection is enough for the package to work: it never needs a second one while it holds the first.

If more than ten syncs of the same subscription overlap, the last ones can stop with `SyncConflictError`. The webhook then answers 500, and Stripe sends the event again.

## Errors in your logger

`createBilling({ onError })` is called with the error and what it is about:

```ts
onError: (error, context) => logger.error({ err: error, ...context }, "billing"),
// context: { source: "webhook", eventId, eventType } or { source: "usage", sourceId, subjectId }
```

| From | Called for |
|------|------------|
| The webhook handler | every event answered with 500: an error from Stripe or the database, `UnknownSubjectError`, or an event of the other mode. Also `SubjectMismatchError`, and every other event stored with a `last_error`: these are answered 200 because a retry cannot fix them. They are an object Stripe no longer has, and meter errors that match no usage row |
| The usage job | a row that could not be sent (Stripe's error), and `UsageNotBilledError` for one that ended as `failed`, `late` or `needs_review`, with `error.status` and `error.reason`. The handler calls it too, for rows Stripe reports as invalid later |

It is not called for a request with a bad signature, since anyone can send one. It is not waited for, and an error it throws is dropped, so it cannot change a response. On a platform that stops the process after the response, use a logger that writes at once.

**Typed errors.** Every error the package throws extends `BillingError`. Errors from Stripe and the database pass through as they are.

| Error | Meaning |
|-------|---------|
| `AlreadySubscribedError`, `UnpaidInvoiceError`, `UnknownPlanError` | Checkout refused |
| `PlanChangeError` | plan change refused, see [Plan changes](#plan-changes) |
| `NoCustomerError` | no portal, because the subject never went through Checkout |
| `CheckoutSessionMismatchError` | the session is another subject's or another app's |
| `InvalidInputError` | an argument is not valid. `error.field` names it |
| `CatalogError` | the catalog in Stripe does not fit the config, or `bootstrapCatalog` was not run |
| `BillingConfigError` | the config or an option is not valid |
| `DuplicateCustomersError` | several Stripe customers carry the subject |
| `SyncConflictError` | too many syncs of one subscription at once |
| `ReconcileError`, `UsageReportingBlockedError` | thrown at the end of a scheduled job, with a summary |

## Usage reporting

`reportPendingUsage` returns `{ sent, retry, failed, late, needsReview, blocked }`. It throws `UsageReportingBlockedError` when something no single row can fix stops reporting: a rejected key (401), a key without the meter-event permission (403), a missing or archived meter, a Stripe error the package does not recognise, or a subscription that does not renew monthly. Those rows stay pending, with the reason in `last_error`, and go out on the first run after the cause is fixed. `err.reason` and `err.summary` say what happened.

**Monthly subscriptions only.** The reporter decides whether usage can still reach an invoice by stepping back one calendar month from the current period start. It refuses, with the same error, subscriptions whose price does not renew every 1 month. The billing interval is stored on `billing_subscription` at sync.

### How each row is reported once

- `source_id` is the primary key, so a repeated usage record is a no-op (`duplicate`), and a changed one is refused (`conflict`).
- The meter event carries `<app>:<source id>` as its `identifier`. Stripe allows 100 characters, so for a longer one it is `<app>.<SHA-256 of the source id>`. The row keeps the full source id, and its `identifier` column has what Stripe got. A retry after a lost response is dropped by Stripe, which deduplicates identifiers for at least 24 hours. Each attempt uses a fresh idempotency key, because Stripe replays a key's saved result, including a 500.
- Rows are claimed with a five-minute lease in one short statement (`FOR UPDATE SKIP LOCKED` inside an UPDATE), so concurrent reporters take disjoint rows. Stripe is called outside any transaction: no connection or row lock is held while Stripe answers. One send takes at most about 95 seconds (30-second timeout, 2 retries with backoff), well inside the lease. A reporter that loses its lease cannot overwrite the new holder's result.
- If Stripe already holds the identifier (an earlier attempt reached Stripe and its response was lost), Stripe refuses the resend. The reporter recognises that refusal and marks the row `sent`. Stripe documents it for v2 as `400 duplicate_meter_event`; on v1 it was observed in test mode as an `invalid_request_error` with the message "An event already exists with identifier <id>.", which only counts when it names the identifier that was sent. The live suite asserts this against Stripe.
- An error the package does not recognise leaves its row pending and does not stop the other rows. A bad key, a missing permission or a missing meter stops the run, since every row would fail.
- A row is marked `failed` by a Stripe error only when the error is a validation error about that row's own data (for example a timestamp out of range). Timeouts, 409, 429 and 5xx leave it pending for the next run.
- A row still unsent 20 hours after its first attempt becomes `needs_review` instead of being resent, since Stripe's dedup window may have passed.
- Usage from a period whose invoice is already finalized becomes `late` and is not sent: Stripe would accept it without ever billing it.
- Usage that arrives before the subject's customer or subscription is synced stays pending, and becomes `needs_review` after 20 hours. Usage after a canceled subscription's last period, or for a subscription without the overage price, is marked `failed`.

### Immediate cancellation

When a subscription is canceled at once, in the Dashboard or by Stripe after the last failed retry, Stripe discards the metered usage of the current period unless the cancellation asks for a final invoice. Cancellation at the end of the period, which is what the portal offers, bills it normally.

It also stops open and draft invoices from being collected by themselves. If the cancellation comes within the finalization grace period, the draft invoice of the previous month has to be finalized by hand.

Rows not sent yet are marked `failed`: with `canceled_without_final_invoice` for the period cut short, and with `canceled_before_invoice_finalized` for the previous month. Rows sent before the cancellation stay `sent`, although Stripe did not bill them. `getOverage` still counts them, so a customer who subscribes again in that month is not billed for them. This lists them:

```sql
select r.source_id, r.subject_id, r.value
from billing_usage_report r join billing_subscription s on s.subject_id = r.subject_id
where r.status = 'sent' and s.ended_at < s.current_period_end
  and r.occurred_at >= s.current_period_start and r.occurred_at < s.ended_at;
```

To cancel at once and still bill the usage, choose the option to invoice now in Stripe.

### Errors Stripe reports later

A 200 from Stripe does not mean the event was billed. Stripe validates meter events afterwards and reports the invalid ones in two events, `v1.billing.meter.error_report_triggered` and `v1.billing.meter.no_meter_found`. The webhook handler marks the rows they name `failed`, with Stripe's code and message in `last_error`.

- Stripe has these two only as thin events, so they need a second webhook destination with its own signing secret (`meterErrorWebhookSecret`). `billing.webhookHandler` takes both destinations, so the app has one route file. It tells the two kinds of event apart by their body and accepts each only with the secret of its own destination.
- An error report lists sample errors, so it may not name every row. Errors that match no row are counted in `last_error` of the stored event in `billing_webhook_event`, and `onError` gets that count.
- A `failed` row is usage that was not billed, and the package never resends it. Alert on both. To bill it after the cause is fixed, enqueue it again under a new source id (for example `<run id>:2`) with the same `occurredAt`, while the invoice of that period is still open.

## Repair

`billing.reconcile()` re-fetches every stored customer's subscriptions with the list API and replaces the rows. `reconcile({ repairCustomers: true })` also restores missing `billing_customer` rows from the `metadata.subject_id` of this app's customers. It counts subjects that have several tagged customers (`duplicateSubjects`) and picks the one with a live subscription, else the oldest. When the stored customer has no live subscription, or was deleted in Stripe, and one other customer of the subject has one, the mapping moves there. Run it on a schedule or whenever the tables look wrong.

### Pruning `billing_webhook_event`

`billing_webhook_event` keeps every delivered event id and is never pruned by the package. Delete old rows on a schedule:

```sql
delete from billing_webhook_event where processed_at < now() - interval '30 days';
```

Keep at least Stripe's live-mode retry window of three days. A row deleted inside that window means a repeat delivery is no longer recognised and the event is processed again. Rows with a null `processed_at` are events that failed and are still waiting for a retry, so the condition above leaves them alone.

## Testing

```bash
bun --filter @context-kit/billing test        # offline: fake Stripe + PGlite
```

- **Offline.** A stateful fake of the Stripe API, reached through stripe-node's own HTTP client, serves objects built from Stripe's published fixtures (`src/testing/fixtures/SOURCE.md`). Webhooks are signed with stripe-node's test signer. Tables live in PGlite.
- **stripe-mock.** `src/__tests__/stripe-mock.test.ts` sends the package's real request parameters to Stripe's official mock, which rejects anything that does not match Stripe's OpenAPI spec. Run `docker run --rm -p 12111:12111 stripe/stripe-mock` and set `STRIPE_MOCK_URL=http://localhost:12111`. CI runs it with `REQUIRE_STRIPE_MOCK=1`.
- **Postgres.** `src/__tests__/postgres.test.ts` checks concurrent reporters and concurrent webhook deliveries on a real server. The suite drops and recreates the `billing_*` tables in whatever database `BILLING_TEST_DATABASE_URL` names, so point it only at a disposable database. Nothing else in that database is touched: the schema push is limited to `billing_*` tables. It ignores `DATABASE_URL`. It runs only when both variables are set: `BILLING_TEST_DATABASE_URL` (a `postgres://` or `postgresql://` URL) and `BILLING_TEST_ALLOW_DROP=1` (the explicit opt-in to the drop). Without both it skips and the warning names what is missing. CI sets both and `REQUIRE_POSTGRES=1`, which makes a missing variable fail the job without printing the URL.

### Live Stripe tests

`src/__live__/stripe-live.test.ts` runs against a real Stripe sandbox through `bun run test:live` when `STRIPE_TEST_SECRET_KEY` is set, and prints a warning and skips otherwise. A plain `bun test` never calls Stripe, even with the key in your shell. It refuses live-mode keys. It covers catalog bootstrap, Checkout Session creation, a subscription lifecycle on a test clock, a cancellation at the end of the period in both billing modes, a metered event on the upcoming invoice, a failed renewal and the grace rule, and webhook delivery through `stripe listen` (skipped when the Stripe CLI is not installed).

```bash
STRIPE_TEST_SECRET_KEY=rk_test_... bun --filter @context-kit/billing test:live
```

To run it, create a **sandbox** in the Stripe Dashboard (Stripe recommends separate sandboxes for local development and CI) and, in that sandbox, a **restricted key** with:

| Resource | Permission |
|----------|------------|
| Customers | Write |
| Checkout Sessions | Write |
| Customer portal | Write |
| Subscriptions | Write |
| Invoices | Write |
| Prices | Write |
| Products | Write |
| Payment Methods | Write |
| Billing Meters | Write |
| Meter Events | Write |
| Test clocks | Write |
| Events | Read |
| Webhook Endpoints | Write |

Store it as `STRIPE_TEST_SECRET_KEY` in your secrets manager. To run the suite in CI, add it as a GitHub Actions secret of the same name and set the repository variable `STRIPE_LIVE_ENABLED` to `true`. Until the variable is set, the "Billing against Stripe sandbox" check is skipped, never shown as passing; once it is set, a missing or invalid key fails the check. The webhook test also needs the Stripe CLI on `PATH`; it receives the key through `STRIPE_API_KEY` in its environment.

## Not built yet

- Storage for a customer-set spending cap. The app enforces its own cap (issue #7, section 3).

# Changelog

All notable changes to `@context-kit/billing` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.1.0] - 2026-12-24

First release.

### Added

- Stripe client wrapper pinned to API version `2026-12-16.endive` (stripe-node 23.4.0), accepting secret or restricted keys
- Drizzle Postgres tables: `billing_customer`, `billing_subscription`, `billing_webhook_event`, `billing_usage_report`
- `ensureCustomer`: one Stripe customer per subject, created with an idempotency key
- Subscription sync from the API (`syncSubscription`, `syncCustomerSubscriptions`) and `reconcile` to rebuild state, which goes on past a failing customer and then throws `ReconcileError`
- `getEntitlement` / `resolveEntitlement`: the plan-gating read, with a grace period for `past_due`. `fallbackPlan` in the config names the plan of a subject without a qualifying subscription, or is `null` for no plan and zero included units (`NoPlanEntitlement`)
- Prorated allowance: `getEntitlement` and `getBillingStatus` return `allowance`, the units for the current calendar month, next to the plan's `includedUnits`. Each plan counts for the share of the month it was held, from the times Stripe bills by, stored in `billing_subscription.plan_history`. `allowance: "full"` in the config turns it off
- `getBillingStatus`: the read for a billing page, with plan, subscription status, period, scheduled cancellation, grace period and included units, from local tables only
- Webhook Route Handler with signature verification and an idempotent event store; payloads are never applied, objects are re-fetched. Events of the other Stripe mode are answered with 500
- The same handler takes the thin meter error events (`v1.billing.meter.error_report_triggered`, `v1.billing.meter.no_meter_found`) with a second signing secret, and marks the usage rows they name `failed` with the reason
- Meter-event outbox (`enqueueUsage`, `reportPendingUsage`) that reports each usage record once, `computeOverage` and `getOverage`. Rows are claimed with a lease and sent outside any transaction; Stripe's refusal of an identifier it already holds ends a row as sent; credential, permission, meter and unrecognised errors leave rows pending and throw `UsageReportingBlockedError`; usage of a period that an immediate cancellation cut short is marked `failed`; monthly subscriptions only
- Hosted Checkout (anchored to the 1st of the month, UTC), success-page fulfilment (`completeCheckout`) and Customer Portal sessions. Checkout is refused with `AlreadySubscribedError` or, while the customer has an unpaid invoice, `UnpaidInvoiceError`
- `previewPlanChange` and `changePlan`: prorated upgrades and downgrades that apply at once and touch only the licensed item, with `PlanChangeError` for a change that is refused. Both take the month's `unitsUsed`, and a downgrade below what was used is refused
- `bootstrapCatalog` to create the meter, products, prices and a Customer Portal configuration, all found again on a re-run. The portal offers payment method updates, invoices and cancellation at period end; `createPortalSession` uses it and throws when it is missing. A price in Stripe that is not monthly, or whose amount differs from the catalog, is an error
- `config.app`, required: the app's name, written to the metadata of everything the package creates. Several apps can share one Stripe account. Events about another app's objects are answered with 200 and stored with the outcome `ignored`, and `reconcile`, Checkout, plan changes and `bootstrapCatalog` leave its objects alone
- Webhook syncs, `reconcile` and the usage job hold no database connection while Stripe answers
- `getEntitlement` and `getBillingStatus` accept a database or transaction as their second argument
- `onError` option: called with every failure in the webhook handler and the usage job
- Typed errors, all extending `BillingError`
- Plan keys in results have the type of the config's keys
- `@context-kit/billing/testing`: the stateful fake Stripe, signed webhook requests and sample configs, for a consumer's own tests
- Usage source ids of up to 500 characters. One that does not fit Stripe's identifier is sent as its SHA-256
- README guide "Adding billing to a Next.js app", with code that CI builds and runs in `e2e/billing-app`
- Offline tests (fake Stripe on Stripe's fixtures, PGlite), a stripe-mock request-shape suite, Postgres concurrency tests, and a live sandbox suite that runs when `STRIPE_TEST_SECRET_KEY` is set

import type Stripe from "stripe";
import { validateConfig } from "./config.js";
import { createStripeClient, type StripeClientOptions } from "./stripe-client.js";
import { ensureCustomer, getCustomerId, type CustomerDetails } from "./customers.js";
import { getEntitlement, type Entitlement } from "./entitlement.js";
import { getBillingStatus, type BillingStatus } from "./status.js";
import { syncSubscription } from "./subscriptions.js";
import { createWebhookHandler, processEvent } from "./webhooks.js";
import { enqueueUsage, getOverage, reportPendingUsage, type UsageRecord } from "./usage.js";
import { createCheckoutSession, completeCheckout, type CheckoutInput } from "./checkout.js";
import { createPortalSession } from "./portal.js";
import { changePlan, previewPlanChange, type PlanChangeInput, type PlanChangePreview, type PlanChangeResult } from "./plan-change.js";
import { reconcile } from "./reconcile.js";
import { BillingConfigError } from "./errors.js";
import type { BillingErrorContext } from "./on-error.js";
import type { BillingConfig, BillingContext, BillingDb } from "./types.js";

export {
  BillingError,
  BillingConfigError,
  CatalogError,
  CheckoutSessionMismatchError,
  DuplicateCustomersError,
  InvalidInputError,
  NoCustomerError,
  SubjectMismatchError,
  SyncConflictError,
  UnknownSubjectError,
  UsageNotBilledError,
} from "./errors.js";
export type { BillingErrorContext } from "./on-error.js";
export type { BillingConfig, BillingContext, BillingDb, PlanDefinition } from "./types.js";
export { validateConfig, UnknownPlanError } from "./config.js";
export { createStripeClient, STRIPE_API_VERSION, type StripeClientOptions } from "./stripe-client.js";
export { ensureCustomer, getCustomerId, type CustomerDetails } from "./customers.js";
export {
  getEntitlement,
  resolveEntitlement,
  type Entitlement,
  type EntitlementReason,
  type EntitlementSubscription,
  type NoPlanEntitlement,
  type PlanEntitlement,
} from "./entitlement.js";
export type { PlanStretch } from "./allowance.js";
export { getBillingStatus, type BillingStatus } from "./status.js";
export { syncSubscription, syncCustomerSubscriptions, type SyncResult } from "./subscriptions.js";
export { createWebhookHandler, processEvent, processEventNotification, type EventOutcome, type WebhookHandlerOptions } from "./webhooks.js";
export {
  computeOverage,
  getOverage,
  enqueueUsage,
  reportPendingUsage,
  isDuplicateIdentifierError,
  UsageReportingBlockedError,
  type BlockedReason,
  type UsageRecord,
  type EnqueueResult,
  type ReportSummary,
} from "./usage.js";
export {
  createCheckoutSession,
  completeCheckout,
  nextMonthStartUtc,
  resolvePricesByLookupKey,
  AlreadySubscribedError,
  UnpaidInvoiceError,
  type CheckoutInput,
} from "./checkout.js";
export {
  previewPlanChange,
  changePlan,
  PlanChangeError,
  type PlanChangeInput,
  type PlanChangePreview,
  type PlanChangeRefusal,
  type PlanChangeResult,
} from "./plan-change.js";
export { createPortalSession, bootstrapPortal, type PortalSettings } from "./portal.js";
export { reconcile, ReconcileError, type ReconcileSummary } from "./reconcile.js";
export { bootstrapCatalog, type Catalog, type BootstrapResult } from "./bootstrap.js";

export type CreateBillingOptions<Plan extends string = string> = {
  db: BillingDb;
  config: BillingConfig<Plan>;
  /** Signing secret of the destination that sends snapshot events. `webhookHandler` needs it. */
  webhookSecret?: string;
  /** Signing secret of the destination that sends the thin meter error events. `webhookHandler` takes both. */
  meterErrorWebhookSecret?: string;
  /**
   * Called with every failure in the webhook handler and the usage reporter, so
   * it reaches the app's logger. It is not waited for, and an error it throws is
   * dropped: it cannot change a response or stop a run.
   */
  onError?: (error: unknown, context: BillingErrorContext) => unknown;
  now?: () => Date;
} & (
  | { stripe: Stripe; secretKey?: never; stripeOptions?: never }
  | { secretKey: string; stripeOptions?: StripeClientOptions; stripe?: never }
);

/**
 * Wires the package to an app's database, Stripe key and plan table. Call it
 * once at module scope and import the result where needed:
 *
 * ```ts
 * // lib/billing.ts
 * export const billing = createBilling({
 *   db,
 *   secretKey: process.env.STRIPE_SECRET_KEY!,
 *   webhookSecret: process.env.STRIPE_WEBHOOK_SECRET,
 *   meterErrorWebhookSecret: process.env.STRIPE_METER_ERROR_WEBHOOK_SECRET,
 *   config: { app: "my-app", plans: { ... }, fallbackPlan: null, overage: { ... }, gracePeriodDays: 7 },
 * });
 * ```
 */
export function createBilling<const Plan extends string>(options: CreateBillingOptions<Plan>) {
  // Below the types of this function a plan key is any string. validateConfig and
  // the reads check it against the config, so the results carry only its own keys.
  const config = validateConfig(options.config);
  let stripe: Stripe;
  if (options.stripe) stripe = options.stripe;
  else if (options.secretKey) stripe = createStripeClient(options.secretKey, options.stripeOptions);
  else throw new BillingConfigError("createBilling needs a stripe client or a secretKey");

  const livemode = options.secretKey ? { livemode: /^[a-z]+_live_/.test(options.secretKey) } : {};
  const ctx: BillingContext = { db: options.db, stripe, config, ...livemode, ...(options.onError ? { onError: options.onError } : {}), ...(options.now ? { now: options.now } : {}) };

  return {
    ctx,
    stripe,
    config: options.config,
    ensureCustomer: (subjectId: string, details?: CustomerDetails) => ensureCustomer(ctx, subjectId, details),
    getCustomerId: (subjectId: string) => getCustomerId(ctx.db, subjectId),
    /** The plan and allowance that apply now, for gating. Local tables only. Pass `db: tx` inside a transaction. */
    getEntitlement: (subjectId: string, db?: BillingDb) => getEntitlement(db ? { ...ctx, db } : ctx, subjectId) as Promise<Entitlement<Plan>>,
    /** For the billing page: plan, subscription status, period, cancellation and grace. Local tables only. Pass `db: tx` inside a transaction. */
    getBillingStatus: (subjectId: string, db?: BillingDb) => getBillingStatus(db ? { ...ctx, db } : ctx, subjectId) as Promise<BillingStatus<Plan>>,
    createCheckoutSession: (input: CheckoutInput) => createCheckoutSession(ctx, input),
    completeCheckout: (sessionId: string, expected: { subjectId: string }) => completeCheckout(ctx, sessionId, expected),
    createPortalSession: (input: { subjectId: string; returnUrl: string; configuration?: string }) =>
      createPortalSession(ctx, input),
    /** What a plan change would cost, for a confirmation page. */
    previewPlanChange: (input: PlanChangeInput) => previewPlanChange(ctx, input) as Promise<PlanChangePreview<Plan>>,
    /** Changes the plan now, prorated on the next invoice. Authorize the request first. */
    changePlan: (input: PlanChangeInput) => changePlan(ctx, input) as Promise<PlanChangeResult<Plan>>,
    syncSubscription: (subscriptionId: string) => syncSubscription(ctx, subscriptionId),
    processEvent: (event: Stripe.Event) => processEvent(ctx, event),
    /** Pass `db: tx` to enqueue inside the transaction that writes your own usage record. */
    enqueueUsage: (record: UsageRecord, db?: BillingDb) => enqueueUsage(db ? { ...ctx, db } : ctx, record),
    /** Units recorded as overage in the month of `at`. Subtract them from the month's usage. Pass `db: tx` inside a transaction. */
    getOverage: (subjectId: string, at: Date, db?: BillingDb) => getOverage(db ? { db } : ctx, subjectId, at),
    reportPendingUsage: (opts?: { limit?: number }) => reportPendingUsage(ctx, opts),
    reconcile: (opts?: { repairCustomers?: boolean }) => reconcile(ctx, opts),
    /** The Route Handler for both webhook destinations. Throws on a request when `webhookSecret` is not set. */
    webhookHandler: options.webhookSecret
      ? createWebhookHandler(ctx, {
          secret: options.webhookSecret,
          ...(options.meterErrorWebhookSecret ? { meterErrorSecret: options.meterErrorWebhookSecret } : {}),
        })
      : async (_request: Request): Promise<Response> => {
          throw new BillingConfigError("billing.webhookHandler needs webhookSecret, the signing secret of the Stripe webhook destination");
        },
  };
}

/** What `createBilling` returns. Without a type argument, plan keys are plain strings. */
export type Billing<Plan extends string = string> = ReturnType<typeof createBilling<Plan>>;

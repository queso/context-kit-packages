import { and, eq, inArray } from "drizzle-orm";
import type Stripe from "stripe";
import { lookupKeyForPlan } from "./config.js";
import { BillingError, CatalogError, CheckoutSessionMismatchError } from "./errors.js";
import { isOurs, otherApp, tag } from "./ownership.js";
import { ensureCustomer, assertSubjectId, type CustomerDetails } from "./customers.js";
import { billingCustomer, billingSubscription } from "./schema/postgres.js";
import { isOtherAppsSubscription, listSubscriptions, syncSubscription, type SyncResult } from "./subscriptions.js";
import { billingLock } from "./locks.js";
import type { BillingContext, BillingDb } from "./types.js";

/** Statuses that still hold a live subscription; a second Checkout would double-bill. */
const LIVE_STATUSES = ["active", "trialing", "past_due", "unpaid", "incomplete", "paused"];

export class AlreadySubscribedError extends BillingError {
  override readonly name = "AlreadySubscribedError";
  constructor(readonly subjectId: string, readonly subscriptionId: string) {
    super(`subject ${subjectId} already has subscription ${subscriptionId}; change its plan instead of opening a new Checkout`);
  }
}

/**
 * The subject's customer has an open subscription invoice, for example from one
 * that Stripe canceled after failed payments. Send the customer to `url` to pay
 * it. Voiding the invoice in Stripe, or marking it uncollectible, lifts the refusal.
 */
export class UnpaidInvoiceError extends BillingError {
  override readonly name = "UnpaidInvoiceError";
  constructor(
    readonly subjectId: string,
    readonly invoiceId: string,
    /** In the currency's smallest unit. */
    readonly amountDue: number,
    readonly currency: string,
    /** Stripe's payment page for the invoice. */
    readonly url: string | null
  ) {
    super(`subject ${subjectId} has unpaid invoice ${invoiceId}; it has to be paid or voided before a new Checkout`);
  }
}

/** 00:00 UTC on the first day of the month after `now`. */
export function nextMonthStartUtc(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
}

/**
 * Indexes prices by lookup key. Stripe moves a lookup key between prices
 * atomically (`transfer_lookup_key`), so a key should name one price; if two
 * active prices ever share one, this throws rather than pick either.
 */
export function indexByLookupKey<P extends { id: string; lookup_key: string | null }>(prices: P[]): Map<string, P> {
  const out = new Map<string, P>();
  for (const p of prices) {
    if (!p.lookup_key) continue;
    const other = out.get(p.lookup_key);
    if (other) {
      throw new CatalogError(`Lookup key "${p.lookup_key}" matches more than one active price (${other.id}, ${p.id}); archive one`);
    }
    out.set(p.lookup_key, p);
  }
  return out;
}

/** Refuses to use something another app made, which happens when two apps in one account chose the same names. */
export function assertNotAnotherApps(config: BillingContext["config"], what: string, metadata: Stripe.Metadata | null | undefined): void {
  const app = otherApp(config, metadata);
  if (app) throw new CatalogError(`${what} belongs to app "${app}", not "${config.app}". Give each app its own lookup keys and meter event name`);
}

/** Looks this app's prices up by lookup key and fails with the missing keys named. */
export async function resolvePricesByLookupKey(
  ctx: Pick<BillingContext, "stripe" | "config">,
  lookupKeys: string[]
): Promise<Map<string, Stripe.Price>> {
  const list = await ctx.stripe.prices.list({ lookup_keys: lookupKeys, active: true, limit: 10 });
  const found = indexByLookupKey(list.data);
  const missing = lookupKeys.filter((k) => !found.has(k));
  if (missing.length > 0) {
    throw new CatalogError(`No active Stripe price with lookup key ${missing.join(", ")}; run bootstrapCatalog first`);
  }
  for (const [lookupKey, price] of found) assertNotAnotherApps(ctx.config, `Price ${price.id} (${lookupKey})`, price.metadata);
  return found;
}

/** The Checkout Session parameters, separated out so their shape can be checked against stripe-mock. */
export function buildCheckoutParams(
  config: BillingContext["config"],
  input: {
    subjectId: string;
    customer: string;
    basePriceId: string;
    overagePriceId: string;
    successUrl: string;
    cancelUrl: string;
    anchorToMonthStart: boolean;
  }
): Stripe.Checkout.SessionCreateParams {
  const params: Stripe.Checkout.SessionCreateParams = {
    mode: "subscription",
    customer: input.customer,
    client_reference_id: input.subjectId,
    // Marks the session as this package's. A Payment Link URL can set client_reference_id, but not metadata.
    metadata: tag(config, { subject_id: input.subjectId }),
    line_items: [
      { price: input.basePriceId, quantity: 1 },
      // Stripe: "Quantity should not be defined when recurring.usage_type=metered."
      { price: input.overagePriceId },
    ],
    subscription_data: {
      metadata: tag(config, { subject_id: input.subjectId }),
      // Stripe computes the anchor when the subscription is created and
      // accounts for short months, so a session needs no expiry handling.
      ...(input.anchorToMonthStart
        ? { billing_cycle_anchor_config: { day_of_month: 1, hour: 0, minute: 0, second: 0 } }
        : {}),
    },
    success_url: input.successUrl,
    cancel_url: input.cancelUrl,
  };
  if (config.automaticTax) {
    params.automatic_tax = { enabled: true };
    params.billing_address_collection = "auto";
    params.customer_update = { address: "auto", name: "auto" };
    params.tax_id_collection = { enabled: true };
  }
  return params;
}

export interface CheckoutInput {
  subjectId: string;
  /** A paid plan key from the config. */
  plan: string;
  /** Include `{CHECKOUT_SESSION_ID}` so the success page can call completeCheckout. */
  successUrl: string;
  cancelUrl: string;
  /** Applied to the Stripe customer on every call. With `automaticTax`, leave `name` out: it would replace the name Checkout collected. */
  customer?: CustomerDetails;
  /**
   * Renew on the 1st of each month at 00:00 UTC so Stripe's billing period
   * matches a calendar-month usage ledger. The first invoice is prorated.
   * Default true.
   */
  anchorToMonthStart?: boolean;
}

/**
 * Creates a hosted Checkout Session for a paid plan and returns its URL. The
 * caller authorizes the request, then redirects:
 *
 * ```ts
 * "use server";
 * export async function upgrade(formData: FormData) {
 *   const account = await requireAccountAdmin(formData.get("account"));   // your auth
 *   const { url } = await billing.createCheckoutSession({ subjectId: String(account.id), plan: "pro", ... });
 *   redirect(url);                                                         // outside any try/catch
 * }
 * ```
 */
export async function createCheckoutSession(
  ctx: BillingContext,
  input: CheckoutInput
): Promise<{ id: string; url: string }> {
  assertSubjectId(input.subjectId);
  const planLookupKey = lookupKeyForPlan(ctx.config, input.plan);

  const prices = await resolvePricesByLookupKey(ctx, [planLookupKey, ctx.config.overage.priceLookupKey]);

  const [live] = await ctx.db
    .select({ id: billingSubscription.stripeSubscriptionId })
    .from(billingSubscription)
    .where(and(eq(billingSubscription.subjectId, input.subjectId), inArray(billingSubscription.status, LIVE_STATUSES)));
  if (live) throw new AlreadySubscribedError(input.subjectId, live.id);

  // Before the transaction below, so its mapping is kept when Stripe refuses the session.
  const customer = await ensureCustomer(ctx, input.subjectId, input.customer);

  // A Checkout can complete before its subscription is synced locally, so the
  // local check above is not enough: ask Stripe too.
  const refuseSubscribed = async (tx: BillingDb) => {
    for (const sub of await listSubscriptions({ ...ctx, db: tx }, customer)) {
      if (LIVE_STATUSES.includes(sub.status)) throw new AlreadySubscribedError(input.subjectId, sub.id);
    }
  };

  // The live-subscription check, the expiry of older open sessions and the
  // create run under one lock per subject, so two concurrent calls cannot each
  // pass the check and leave two open sessions. The lock is held across a few
  // Stripe calls and only blocks Checkouts for the same subject.
  return ctx.db.transaction(async (tx) => {
    await billingLock(tx, "checkout:" + input.subjectId);
    await refuseSubscribed(tx);
    // A new subscription must not be a way around the last one's unpaid invoice.
    for await (const invoice of ctx.stripe.invoices.list({ customer, status: "open", limit: 100 })) {
      const details = invoice.parent?.subscription_details;
      if (invoice.amount_remaining <= 0 || !details) continue;
      const subscriptionId = typeof details.subscription === "string" ? details.subscription : details.subscription.id;
      if (!(await isOtherAppsSubscription({ ...ctx, db: tx }, subscriptionId, details.metadata))) {
        throw new UnpaidInvoiceError(input.subjectId, invoice.id!, invoice.amount_remaining, invoice.currency, invoice.hosted_invoice_url ?? null);
      }
    }

    const params = buildCheckoutParams(ctx.config, {
      subjectId: input.subjectId,
      customer,
      basePriceId: prices.get(planLookupKey)!.id,
      overagePriceId: prices.get(ctx.config.overage.priceLookupKey)!.id,
      successUrl: input.successUrl,
      cancelUrl: input.cancelUrl,
      anchorToMonthStart: input.anchorToMonthStart !== false,
    });
    const session = await ctx.stripe.checkout.sessions.create(params);
    if (!session.url) throw new BillingError("Stripe returned a Checkout Session without a URL");

    // An older open session could be completed after this one, or after a
    // subscription starts, and would bill a second subscription. Expire them
    // only once the new session exists, so a failed create leaves the old one.
    // Each call creates its session and then expires every other open one, so
    // a subject has at most one older open session when the next call runs and
    // this loop normally makes one call. It stays sequential.
    // The customer may have completed an older session since the first check, or
    // while this loop runs (its expiry then fails). So look for a subscription
    // once more before handing out the new session, and expire it if there is one.
    try {
      let expiryFailed: unknown;
      for await (const old of ctx.stripe.checkout.sessions.list({ customer, status: "open", limit: 100 })) {
        if (old.id === session.id || !isOurs(ctx.config, old.metadata)) continue;
        await ctx.stripe.checkout.sessions.expire(old.id).catch((err: unknown) => (expiryFailed ??= err));
      }
      await refuseSubscribed(tx);
      if (expiryFailed) throw expiryFailed;
    } catch (err) {
      // Its URL was never returned, so nobody can pay it even if this fails.
      await ctx.stripe.checkout.sessions.expire(session.id).catch(() => {});
      throw err;
    }
    return { id: session.id, url: session.url };
  });
}

/**
 * Maps a subject to the Stripe customer a Checkout Session used. Does nothing
 * when the session has no customer, was not created by this package, or the
 * mapping already exists.
 */
export async function recordSessionCustomer(
  db: BillingDb,
  session: Pick<Stripe.Checkout.Session, "customer" | "livemode" | "metadata">,
  subjectId: string
): Promise<void> {
  const customerId = typeof session.customer === "string" ? session.customer : session.customer?.id;
  if (!customerId || session.metadata?.subject_id !== subjectId) return;
  await db
    .insert(billingCustomer)
    .values({ subjectId, stripeCustomerId: customerId, livemode: session.livemode })
    .onConflictDoNothing();
}

/**
 * Fulfils a finished Checkout from the success page. Stripe advises triggering
 * fulfilment there as well as from the webhook, since the webhook can be late;
 * both paths run the same idempotent sync. Returns null while the session is
 * still open.
 */
export async function completeCheckout(
  ctx: BillingContext,
  sessionId: string,
  expected: { subjectId: string }
): Promise<SyncResult | null> {
  // livemode is not compared with the key's mode: one database pairs with one Stripe mode (README, "one database per Stripe mode").
  const session = await ctx.stripe.checkout.sessions.retrieve(sessionId);
  if (session.client_reference_id !== expected.subjectId || !isOurs(ctx.config, session.metadata)) {
    throw new CheckoutSessionMismatchError(sessionId, expected.subjectId);
  }
  if (session.status !== "complete" || session.mode !== "subscription" || !session.subscription) return null;

  await recordSessionCustomer(ctx.db, session, expected.subjectId);
  const subscriptionId = typeof session.subscription === "string" ? session.subscription : session.subscription.id;
  return syncSubscription(ctx, subscriptionId);
}

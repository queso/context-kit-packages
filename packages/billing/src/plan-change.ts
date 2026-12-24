import { eq } from "drizzle-orm";
import type Stripe from "stripe";
import { resolvePricesByLookupKey } from "./checkout.js";
import { proratedAllowance } from "./allowance.js";
import { BillingError, InvalidInputError } from "./errors.js";
import { lookupKeyForPlan, UnknownPlanError } from "./config.js";
import { holdingOf } from "./entitlement.js";
import { assertSubjectId, getCustomerId } from "./customers.js";
import { billingLock } from "./locks.js";
import { billingSubscription } from "./schema/postgres.js";
import { listSubscriptions, planKeyForPrice, splitItems, syncSubscription } from "./subscriptions.js";
import type { BillingContext, BillingDb } from "./types.js";

export type PlanChangeRefusal =
  /** Not a plan in the config, or the fallback plan, which has no price. */
  | "unknown_plan"
  /** The subscription is already on that plan. */
  | "current_plan"
  /** No subscription that is active or trialing. `status` says what there is instead. */
  | "no_active_subscription"
  /** The subject has used more this month than its allowance after the change to a smaller plan. */
  | "allowance_used"
  /** Several active subscriptions, several licensed items, a subscription schedule, or a price with another interval. */
  | "unsupported_subscription";

/** Thrown when a plan change is refused. Nothing was changed. */
export class PlanChangeError extends BillingError {
  override readonly name = "PlanChangeError";
  constructor(
    readonly reason: PlanChangeRefusal,
    message: string,
    /** For `no_active_subscription`: the status of the subject's newest subscription, or null without one. */
    readonly status: string | null = null
  ) {
    super(message);
  }
}

export interface PlanChangeInput {
  subjectId: string;
  /** The plan to change to: a key of the config's plans that has a price. */
  plan: string;
  /**
   * Units the subject has used in the current UTC calendar month, from the app's
   * ledger, without those already recorded as overage (`getOverage`). A downgrade gives money back for the rest of the month, so it is
   * refused as `allowance_used` when more was used than the subject would then
   * have paid for. An upgrade is never refused for this.
   */
  unitsUsed: number;
}

export interface PlanChangePreview<Plan extends string = string> {
  subscriptionId: string;
  /** Null when the current price is not a plan in the config. */
  fromPlan: Plan | null;
  toPlan: Plan;
  currency: string;
  /** The allowance for the current month if the change were made now. */
  allowance: number;
  /**
   * What this change adds to the next invoice, before tax and discounts, in the
   * currency's smallest unit: the new plan's price for the rest of the period
   * minus the old plan's. Negative for a downgrade, which is a credit.
   */
  prorationAmount: number;
  /** Total of the next invoice if the change were made now: the next period, prorations, and overage so far. */
  nextInvoiceTotal: number;
  /** When that invoice is due to be created: the end of the current period. */
  nextInvoiceAt: Date | null;
}

export interface PlanChangeResult<Plan extends string = string> {
  subscriptionId: string;
  fromPlan: Plan | null;
  toPlan: Plan;
  /**
   * False when Stripe made the change but the local row could not be refreshed.
   * The `customer.subscription.updated` webhook or `reconcile` refreshes it.
   */
  synced: boolean;
}

/**
 * The parameters of an items update that swaps the licensed price and nothing
 * else. The quantity is repeated, because Stripe sets it to 1 when the price
 * changes and no quantity is sent.
 */
function swapParams(itemId: string, priceId: string, quantity: number | undefined) {
  return {
    items: [{ id: itemId, price: priceId, ...(quantity === undefined ? {} : { quantity }) }],
    proration_behavior: "create_prorations" as const,
  };
}

/**
 * The update a plan change sends. It names only the licensed item, so the
 * metered item stays, and leaves `billing_cycle_anchor` out, which keeps it
 * where it is for a price with the same interval. Separate from changePlan so
 * its shape can be checked against stripe-mock.
 */
export function buildPlanChangeParams(itemId: string, priceId: string, quantity?: number): Stripe.SubscriptionUpdateParams {
  return swapParams(itemId, priceId, quantity);
}

/** The matching preview request. */
export function buildPlanPreviewParams(input: {
  customer: string;
  subscription: string;
  itemId: string;
  priceId: string;
  quantity?: number;
}): Stripe.InvoiceCreatePreviewParams {
  return {
    customer: input.customer,
    subscription: input.subscription,
    subscription_details: swapParams(input.itemId, input.priceId, input.quantity),
  };
}

interface PlannedChange {
  sub: Stripe.Subscription;
  customerId: string;
  item: Stripe.SubscriptionItem;
  priceId: string;
  fromPlan: string | null;
  /** This month's allowance after the change. */
  allowance: number;
}

const CHANGEABLE = new Set<string>(["active", "trialing"]);

/** This month's allowance before a change of `sub` to `plan`, and after it if it is made now. */
async function allowances(ctx: BillingContext, db: BillingDb, input: PlanChangeInput, sub: Stripe.Subscription, fromPlan: string | null) {
  // The stored row can lag behind Stripe, and a wrong history would let a
  // downgrade through or refuse one.
  const { outcome } = await syncSubscription({ ...ctx, db }, sub.id);
  if (outcome !== "synced") {
    throw new PlanChangeError("unsupported_subscription", `cannot change the plan of ${sub.id}: its metadata in Stripe names another subject`);
  }
  const units = (plan: string | null) => (plan === null ? 0 : ctx.config.plans[plan]!.includedUnits);
  if (ctx.config.allowance === "full") return { before: units(fromPlan), after: units(input.plan) };

  const rows = await db.select().from(billingSubscription).where(eq(billingSubscription.subjectId, input.subjectId));
  const now = ctx.now?.() ?? new Date();
  const holdings = rows.map((row) => ({ id: row.stripeSubscriptionId, ...holdingOf(ctx.config, row, now) }));
  const change = { plan: input.plan, from: now.toISOString() };
  const changed = holdings.map((h) => (h.id === sub.id ? { ...h, history: [...h.history, change] } : h));
  return { before: proratedAllowance(ctx.config, holdings, now), after: proratedAllowance(ctx.config, changed, now) };
}

/** Finds what a change would touch, from Stripe rather than the local rows, which can lag behind it. */
async function planChange(ctx: BillingContext, db: BillingDb, input: PlanChangeInput, lookupKey: string): Promise<PlannedChange> {
  const customerId = await getCustomerId(db, input.subjectId);
  if (!customerId) throw new PlanChangeError("no_active_subscription", `subject ${input.subjectId} has no subscription`);

  const subs = await listSubscriptions({ ...ctx, db }, customerId);
  const active = subs.filter((s) => CHANGEABLE.has(s.status));
  const [sub] = active;
  if (!sub) {
    // Stripe lists newest first. A past_due subscription is refused as well: a
    // proration assumes the open invoice will be paid, so a downgrade would
    // credit time the customer never paid for.
    const status = subs[0]?.status ?? null;
    throw new PlanChangeError(
      "no_active_subscription",
      `subject ${input.subjectId} has no active subscription${status ? ` (it is ${status})` : ""}`,
      status
    );
  }
  const unsupported = (why: string) => new PlanChangeError("unsupported_subscription", `cannot change the plan of ${sub.id}: ${why}`);
  if (active.length > 1) throw unsupported(`the subject has ${active.length} active subscriptions`);
  if (sub.schedule) throw unsupported("a subscription schedule controls it and would undo the change");

  const { licensed } = splitItems(ctx.config, sub);
  const [item] = licensed;
  if (!item || licensed.length > 1) throw unsupported(`it has ${licensed.length} licensed items, expected 1`);

  const fromPlan = planKeyForPrice(ctx.config, item.price);
  if (fromPlan === input.plan) {
    throw new PlanChangeError("current_plan", `subject ${input.subjectId} is already on plan "${input.plan}"`);
  }

  const price = (await resolvePricesByLookupKey(ctx, [lookupKey])).get(lookupKey)!;
  const [from, to] = [item.price.recurring, price.recurring];
  if (from?.interval !== to?.interval || from?.interval_count !== to?.interval_count) {
    throw unsupported(`price ${price.id} renews on another interval, which would move the billing anchor`);
  }
  const { before, after } = await allowances(ctx, db, input, sub, fromPlan);
  if (after < before && input.unitsUsed > after) {
    throw new PlanChangeError(
      "allowance_used",
      `subject ${input.subjectId} has used ${input.unitsUsed} units this month, more than the ${after} it would have after changing to "${input.plan}"`
    );
  }
  return { sub, customerId, item, priceId: price.id, fromPlan, allowance: after };
}

function targetLookupKey(ctx: BillingContext, input: PlanChangeInput): string {
  assertSubjectId(input.subjectId);
  if (!Number.isInteger(input.unitsUsed) || input.unitsUsed < 0) throw new InvalidInputError("unitsUsed", "unitsUsed must be a non-negative integer");
  try {
    return lookupKeyForPlan(ctx.config, input.plan);
  } catch (err) {
    if (err instanceof UnknownPlanError) throw new PlanChangeError("unknown_plan", err.message);
    throw err;
  }
}

/**
 * What changing to `plan` now would cost, for the confirmation page. Changes
 * nothing. Refuses the same changes as changePlan, with the same errors.
 *
 * Prorations are computed to the second, so the amount changePlan produces a
 * few minutes later can differ by a few cents.
 */
export async function previewPlanChange(ctx: BillingContext, input: PlanChangeInput): Promise<PlanChangePreview> {
  const lookupKey = targetLookupKey(ctx, input);
  const { sub, customerId, item, priceId, fromPlan, allowance } = await planChange(ctx, ctx.db, input, lookupKey);
  const invoice = await ctx.stripe.invoices.createPreview(
    buildPlanPreviewParams({ customer: customerId, subscription: sub.id, itemId: item.id, priceId, quantity: item.quantity })
  );

  // Stripe: "The recommended way to get only the prorations being previewed on
  // the invoice is to consider line items where
  // parent.subscription_item_details.proration is true." Prorations left by an
  // earlier change are invoice items, so they are not counted here.
  const embedded = invoice.lines;
  const lines = embedded.has_more ? ctx.stripe.invoices.listLineItems(invoice.id, { limit: 100 }) : embedded.data;
  let prorationAmount = 0;
  for await (const line of lines) {
    if (line.parent?.subscription_item_details?.proration) prorationAmount += line.amount;
  }
  return {
    subscriptionId: sub.id,
    fromPlan,
    toPlan: input.plan,
    allowance,
    currency: invoice.currency,
    prorationAmount,
    nextInvoiceTotal: invoice.total,
    nextInvoiceAt: item.current_period_end ? new Date(item.current_period_end * 1000) : null,
  };
}

/** The result of an update is unknown when no answer came (no status) or Stripe answered 5xx. */
function outcomeUnknown(err: unknown): boolean {
  const status = (err as { statusCode?: unknown } | null)?.statusCode;
  return typeof status !== "number" || status >= 500;
}

/**
 * Moves the subject's subscription to another plan, now. The unused time on the
 * old plan is credited and the rest of the period on the new one is charged,
 * both on the next invoice. Only the licensed item changes: the metered overage
 * item and the billing anchor stay as they are.
 *
 * The caller authorizes the request first, like every billing action.
 *
 * Stripe is read and updated under one lock per subject, shared with Checkout,
 * so a repeated click finds the change already made and is refused as
 * `current_plan` instead of prorating twice.
 */
export async function changePlan(ctx: BillingContext, input: PlanChangeInput): Promise<PlanChangeResult> {
  const lookupKey = targetLookupKey(ctx, input);
  let changed: { subscriptionId: string; fromPlan: string | null } | undefined;
  try {
    await ctx.db.transaction(async (tx) => {
      await billingLock(tx, "checkout:" + input.subjectId);
      const { sub, item, priceId, fromPlan } = await planChange(ctx, tx, input, lookupKey);
      try {
        await ctx.stripe.subscriptions.update(sub.id, buildPlanChangeParams(item.id, priceId, item.quantity), {
          // One key per call. It covers stripe-node's own retries of this request.
          // It is not derived from the two plans alone, because Stripe replays a
          // key's saved response for at least 24 hours: changing pro to team, back,
          // and to team again would answer 200 the third time and change nothing.
          // A second call is stopped by the lock and the read above.
          idempotencyKey: `context-kit-billing:plan:${sub.id}:${priceId}:${crypto.randomUUID()}`,
        });
      } catch (err) {
        // Stripe may have made the change even though its answer was lost. Look.
        if (!outcomeUnknown(err)) throw err;
        const current = await ctx.stripe.subscriptions.retrieve(sub.id).catch(() => null);
        if (current?.items.data.find((i) => i.id === item.id)?.price.id !== priceId) throw err;
      }
      changed = { subscriptionId: sub.id, fromPlan };
    });
  } catch (err) {
    if (err instanceof PlanChangeError && err.reason === "current_plan") await refreshStaleRows(ctx, input);
    // Once Stripe made the change, a failing commit (only a sync from before the
    // change was written in the transaction) must not report it as failed.
    if (!changed) throw err;
  }

  const { subscriptionId, fromPlan } = changed!;
  const synced = await syncSubscription(ctx, subscriptionId).then(
    (result) => result.outcome === "synced",
    () => false
  );
  return { subscriptionId, fromPlan, toPlan: input.plan, synced };
}

/**
 * The subject is on the requested plan at Stripe. If a stored row still names
 * another plan (a webhook that has not arrived), refresh it. Failing to do so
 * does not change the answer.
 */
async function refreshStaleRows(ctx: BillingContext, input: PlanChangeInput): Promise<void> {
  try {
    const rows = await ctx.db
      .select({ id: billingSubscription.stripeSubscriptionId, status: billingSubscription.status, planKey: billingSubscription.planKey })
      .from(billingSubscription)
      .where(eq(billingSubscription.subjectId, input.subjectId));
    for (const row of rows) {
      if (row.status !== "canceled" && row.planKey !== input.plan) await syncSubscription(ctx, row.id);
    }
  } catch {
    // The webhook or reconcile will refresh it.
  }
}

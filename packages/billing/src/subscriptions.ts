import { eq } from "drizzle-orm";
import type Stripe from "stripe";
import { hasPlan, planForLookupKey } from "./config.js";
import { billingLock } from "./locks.js";
import { updatePlanHistory } from "./plan-history.js";
import { billingCustomer, billingSubscription } from "./schema/postgres.js";
import type { BillingConfig, BillingContext } from "./types.js";

export type SyncResult =
  | { outcome: "synced"; subjectId: string; subscriptionId: string }
  /** No billing_customer row for the customer and no subject_id metadata. */
  | { outcome: "unknown_subject"; subscriptionId: string }
  /** metadata.subject_id names a different subject than the customer mapping. Not stored, except to refresh a row stored before. */
  | { outcome: "subject_mismatch"; subscriptionId: string };

const fromUnix = (s: number | null | undefined): Date | null =>
  typeof s === "number" ? new Date(s * 1000) : null;

const idOf = (v: string | { id: string } | null | undefined): string | null =>
  v == null ? null : typeof v === "string" ? v : v.id;

/** The plan a price belongs to, or null when it is not one of the config's plans. */
export function planKeyForPrice(config: BillingConfig, price: Stripe.Price): string | null {
  const byLookup = planForLookupKey(config, price.lookup_key);
  if (byLookup) return byLookup;
  // A grandfathered price lost its lookup key to a newer price. bootstrap and
  // price migrations tag every plan price with metadata.plan_key so it is still
  // recognised.
  const tagged = price.metadata?.plan_key;
  return tagged && hasPlan(config, tagged) ? tagged : null;
}

/** Tells a subscription's licensed items (the plan) from its metered overage item. */
export function splitItems(
  config: BillingConfig,
  sub: Stripe.Subscription
): { licensed: Stripe.SubscriptionItem[]; overage: Stripe.SubscriptionItem | undefined } {
  const items = sub.items.data;
  // Prefer the configured lookup key. A single metered item with another key is
  // taken as a grandfathered overage price; with several, none is guessed.
  const metered = items.filter((i) => i.price.recurring?.usage_type === "metered");
  const overage =
    items.find((i) => i.price.lookup_key === config.overage.priceLookupKey) ?? (metered.length === 1 ? metered[0] : undefined);
  return { licensed: items.filter((i) => i !== overage && i.price.recurring?.usage_type !== "metered"), overage };
}

/**
 * The subject a subscription belongs to. The stored customer mapping is the
 * checked path and wins. `metadata.subject_id` on the subscription (set by this
 * package's Checkout) and on the customer (set by ensureCustomer) are fallbacks
 * for a customer not mapped yet. If the mapping exists and either metadata
 * disagrees with it, or there is no mapping and the two metadata sources
 * disagree, something outside this package edited one of them, so the
 * subscription is not attributed to any. `sub.customer` is read as an expanded
 * object when the caller expanded it; a string or a deleted customer carries no
 * metadata.
 */
async function resolveSubject(
  ctx: BillingContext,
  sub: Stripe.Subscription
): Promise<{ subjectId: string } | { problem: "unknown_subject" | "subject_mismatch" }> {
  const customerId = idOf(sub.customer);
  const [row] = customerId
    ? await ctx.db
        .select({ subjectId: billingCustomer.subjectId })
        .from(billingCustomer)
        .where(eq(billingCustomer.stripeCustomerId, customerId))
    : [];
  const fromSubscription = sub.metadata?.subject_id || undefined;
  const customer = typeof sub.customer === "object" && sub.customer && !("deleted" in sub.customer && sub.customer.deleted)
    ? (sub.customer as Stripe.Customer)
    : null;
  const fromCustomer = customer?.metadata?.subject_id || undefined;
  const claimed = [fromSubscription, fromCustomer].filter((v): v is string => !!v);
  if (row ? claimed.some((v) => v !== row.subjectId) : claimed.length === 2 && claimed[0] !== claimed[1]) {
    return { problem: "subject_mismatch" };
  }
  const subjectId = row?.subjectId ?? claimed[0];
  return subjectId ? { subjectId } : { problem: "unknown_subject" };
}

/**
 * When the subscription's unpaid stretch began, which is where the grace period
 * counts from. It is the finalization time of the oldest open invoice, not the
 * latest one: a renewal while past_due adds a newer invoice, and counting from
 * that would restart the grace period every month. An invoice left open from
 * before the newest paid one belongs to an earlier stretch and does not count. A
 * previously stored value is kept if it is earlier (for example, the old invoice
 * was marked uncollectible) and no invoice has been paid since it; the current
 * time is the fallback, so a past_due row is never without one.
 */
async function firstUnpaidAt(ctx: BillingContext, sub: Stripe.Subscription, storedSince: Date | null, now: Date): Promise<Date> {
  // Stripe lists invoices newest first.
  const paid = (await ctx.stripe.invoices.list({ subscription: sub.id, status: "paid", limit: 1 })).data[0];
  const paidInvoiceFrom = fromUnix(paid?.status_transitions?.finalized_at);
  const candidates: Date[] = [];
  for await (const invoice of ctx.stripe.invoices.list({ subscription: sub.id, status: "open", limit: 100 })) {
    const finalized = fromUnix(invoice.status_transitions?.finalized_at);
    if (finalized && !(paidInvoiceFrom && finalized < paidInvoiceFrom)) candidates.push(finalized);
  }
  if (storedSince) {
    // A payment after the stored date means that unpaid stretch ended, even if
    // the sync that saw the subscription active again was missed.
    const paidAt = fromUnix(paid?.status_transitions?.paid_at);
    if (!paidAt || paidAt <= storedSince) candidates.push(storedSince);
  }
  if (candidates.length === 0) return now;
  return new Date(Math.min(...candidates.map((d) => d.getTime())));
}

/**
 * Writes a subscription object, fetched from the API, into
 * `billing_subscription`. The whole row is replaced. Two columns also depend on
 * what was stored: `past_due_since` and `plan_history`.
 *
 * Not exported: it must run under syncSubscription's advisory lock, otherwise
 * an older fetch can overwrite a newer one.
 */
async function storeSubscription(
  ctx: BillingContext,
  sub: Stripe.Subscription
): Promise<SyncResult> {
  const resolved = await resolveSubject(ctx, sub);
  const customerId = idOf(sub.customer);

  // Usage reporting and plan changes look the customer up by subject, so a
  // subject known only from metadata is mapped here. An existing mapping stands,
  // and an ended subscription does not claim one: the subject may have moved on
  // to another customer.
  if ("subjectId" in resolved && customerId && sub.status !== "canceled" && sub.status !== "incomplete_expired") {
    await ctx.db.insert(billingCustomer).values({ subjectId: resolved.subjectId, stripeCustomerId: customerId, livemode: sub.livemode }).onConflictDoNothing();
  }

  // Only a licensed item can be the base. With none, there is no plan. An
  // add-on the config does not know must not hide the plan next to it.
  const { licensed, overage: overageItem } = splitItems(ctx.config, sub);
  const baseItem = licensed.find((i) => planKeyForPrice(ctx.config, i.price) !== null) ?? licensed[0];

  const planKey = baseItem ? planKeyForPrice(ctx.config, baseItem.price) : null;

  const now = ctx.now?.() ?? new Date();
  const [stored] = await ctx.db
    .select()
    .from(billingSubscription)
    .where(eq(billingSubscription.stripeSubscriptionId, sub.id));
  // Only past_due has a grace period; unpaid gives no paid plan by design (#7).
  const pastDueSince = sub.status === "past_due" ? await firstUnpaidAt(ctx, sub, stored?.pastDueSince ?? null, now) : null;

  const basePriceId = baseItem?.price.id ?? null;
  const currentPeriodStart = fromUnix(baseItem?.current_period_start ?? overageItem?.current_period_start);
  const current = { planKey, basePriceId, periodStart: currentPeriodStart };
  const planHistory = await updatePlanHistory(ctx, sub, stored, current, (price) => planKeyForPrice(ctx.config, price), now);

  const facts = {
    stripeCustomerId: customerId ?? "",
    status: sub.status,
    planKey,
    planHistory,
    basePriceId,
    overagePriceId: overageItem?.price.id ?? null,
    billingInterval: baseItem?.price.recurring?.interval ?? overageItem?.price.recurring?.interval ?? null,
    billingIntervalCount: baseItem?.price.recurring?.interval_count ?? overageItem?.price.recurring?.interval_count ?? null,
    currentPeriodStart,
    currentPeriodEnd: fromUnix(baseItem?.current_period_end ?? overageItem?.current_period_end),
    cancelAt: fromUnix(sub.cancel_at),
    endedAt: fromUnix(sub.ended_at),
    trialEnd: fromUnix(sub.trial_end),
    pastDueSince,
    livemode: sub.livemode,
    syncedAt: now,
  };

  if ("problem" in resolved) {
    // A row stored while the attribution was clear keeps its subject, and still
    // follows Stripe. Otherwise a cancellation would never reach it, and the
    // subject would keep a plan that has ended.
    await ctx.db.update(billingSubscription).set(facts).where(eq(billingSubscription.stripeSubscriptionId, sub.id));
    return { outcome: resolved.problem, subscriptionId: sub.id };
  }
  const { subjectId } = resolved;
  await ctx.db
    .insert(billingSubscription)
    .values({ stripeSubscriptionId: sub.id, subjectId, ...facts })
    .onConflictDoUpdate({ target: billingSubscription.stripeSubscriptionId, set: { subjectId, ...facts } });

  return { outcome: "synced", subjectId, subscriptionId: sub.id };
}

/**
 * Fetches one subscription from Stripe and stores its current state.
 *
 * Fetch and store run under a transaction-scoped advisory lock keyed on the
 * subscription id. Two concurrent deliveries for one subscription therefore
 * run one after the other, and the second fetches after the first has stored,
 * so an older response can never overwrite a newer one. The lock is held for
 * one Stripe GET (normally well under a second; at most about 95 seconds with
 * the client's 30-second timeout and 2 retries) and only blocks syncs of the
 * same subscription.
 */
export async function syncSubscription(
  ctx: BillingContext,
  subscriptionId: string
): Promise<SyncResult> {
  return ctx.db.transaction(async (tx) => {
    await billingLock(tx, subscriptionId);
    const sub = await ctx.stripe.subscriptions.retrieve(subscriptionId, {
      expand: ["latest_invoice", "customer"],
    });
    return storeSubscription({ ...ctx, db: tx }, sub);
  });
}

function isResourceMissing(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === "resource_missing";
}

/**
 * Every subscription of a customer, canceled ones included. None for a customer
 * that was deleted in Stripe, which cancels its subscriptions. A customer Stripe
 * does not know at all stays an error: the key may be of another account.
 */
export async function listSubscriptions(ctx: BillingContext, customerId: string): Promise<Stripe.Subscription[]> {
  const subs: Stripe.Subscription[] = [];
  try {
    for await (const sub of ctx.stripe.subscriptions.list({ customer: customerId, status: "all", limit: 100 })) subs.push(sub);
  } catch (err) {
    if (!isResourceMissing(err)) throw err;
    const customer = await ctx.stripe.customers.retrieve(customerId).catch(() => null);
    if (!customer?.deleted) throw err;
  }
  return subs;
}

/**
 * Re-syncs every subscription of a customer, canceled ones included. The list
 * API (read-after-write consistent, unlike search) supplies the ids; each one
 * is then fetched and stored through syncSubscription, under its lock.
 */
export async function syncCustomerSubscriptions(
  ctx: BillingContext,
  customerId: string
): Promise<SyncResult[]> {
  const subs = await listSubscriptions(ctx, customerId);
  const results: SyncResult[] = [];
  for (const { id } of subs) results.push(await syncSubscription(ctx, id));
  return results;
}

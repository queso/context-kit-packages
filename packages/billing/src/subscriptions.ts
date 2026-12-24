import { and, eq, inArray } from "drizzle-orm";
import type Stripe from "stripe";
import { hasPlan, planForLookupKey } from "./config.js";
import { SyncConflictError } from "./errors.js";
import { isOurs, otherApp } from "./ownership.js";
import { updatePlanHistory } from "./plan-history.js";
import { billingCustomer, billingSubscription } from "./schema/postgres.js";
import type { BillingConfig, BillingContext } from "./types.js";

export type SyncResult =
  | { outcome: "synced"; subjectId: string; subscriptionId: string }
  /** No billing_customer row for the customer and no subject_id metadata. */
  | { outcome: "unknown_subject"; subscriptionId: string }
  /** Its metadata does not name this app, and it was never stored. Nothing was done. */
  | { outcome: "other_app"; subscriptionId: string }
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
  const tagged = otherApp(config, price.metadata) ? undefined : price.metadata?.plan_key;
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
  // An item of another app on the same subscription is never this app's overage.
  const metered = items.filter((i) => i.price.recurring?.usage_type === "metered" && !otherApp(config, i.price.metadata));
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
 * metadata, and one of another app has that app's subject id.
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
  const fromCustomer = isOurs(ctx.config, customer?.metadata) ? customer?.metadata.subject_id : undefined;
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

type StoredSubscription = typeof billingSubscription.$inferSelect;

/** The date a scheduled cancellation takes effect, whichever of its two fields Stripe filled. */
function scheduledEnd(sub: Stripe.Subscription, periodEnd: Date | null): Date | null {
  // In flexible billing mode the portal sets cancel_at. In classic mode it sets
  // cancel_at_period_end, and Stripe documents that cancel_at is then set too.
  if (sub.cancel_at) return fromUnix(sub.cancel_at);
  return sub.cancel_at_period_end && !sub.ended_at ? periodEnd : null;
}

/**
 * The columns that describe a subscription fetched from Stripe. Two also depend
 * on what was stored: `past_due_since` and `plan_history`. Reads more from
 * Stripe, and nothing from the database.
 */
async function describeSubscription(ctx: BillingContext, sub: Stripe.Subscription, stored: StoredSubscription | undefined) {
  // Only a licensed item can be the base. With none, there is no plan. An
  // add-on the config does not know must not hide the plan next to it.
  const { licensed, overage: overageItem } = splitItems(ctx.config, sub);
  const baseItem = licensed.find((i) => planKeyForPrice(ctx.config, i.price) !== null) ?? licensed[0];

  const planKey = baseItem ? planKeyForPrice(ctx.config, baseItem.price) : null;

  const now = ctx.now?.() ?? new Date();
  // Only past_due has a grace period; unpaid gives no paid plan by design (#7).
  const pastDueSince = sub.status === "past_due" ? await firstUnpaidAt(ctx, sub, stored?.pastDueSince ?? null, now) : null;

  const basePriceId = baseItem?.price.id ?? null;
  const currentPeriodStart = fromUnix(baseItem?.current_period_start ?? overageItem?.current_period_start);
  const currentPeriodEnd = fromUnix(baseItem?.current_period_end ?? overageItem?.current_period_end);
  const current = { planKey, basePriceId, periodStart: currentPeriodStart };
  const planHistory = await updatePlanHistory(ctx, sub, stored, current, (price) => planKeyForPrice(ctx.config, price), now);

  return {
    stripeCustomerId: idOf(sub.customer) ?? "",
    status: sub.status,
    planKey,
    planHistory,
    basePriceId,
    overagePriceId: overageItem?.price.id ?? null,
    billingInterval: baseItem?.price.recurring?.interval ?? overageItem?.price.recurring?.interval ?? null,
    billingIntervalCount: baseItem?.price.recurring?.interval_count ?? overageItem?.price.recurring?.interval_count ?? null,
    currentPeriodStart,
    currentPeriodEnd,
    cancelAt: scheduledEnd(sub, currentPeriodEnd),
    endedAt: fromUnix(sub.ended_at),
    trialEnd: fromUnix(sub.trial_end),
    pastDueSince,
    livemode: sub.livemode,
    syncedAt: now,
  };
}

/**
 * Writes a fetched subscription, if the row is still the one that was `stored`
 * when the fetch began. Returns null when another sync has written since.
 */
async function storeSubscription(
  ctx: BillingContext,
  sub: Stripe.Subscription,
  stored: StoredSubscription | undefined,
  facts: Awaited<ReturnType<typeof describeSubscription>>
): Promise<SyncResult | null> {
  // Without this app's tag, the metadata does not say whose it is.
  const resolved = stored && !isOurs(ctx.config, sub.metadata) ? { subjectId: stored.subjectId } : await resolveSubject(ctx, sub);
  const subjectId = "subjectId" in resolved ? resolved.subjectId : undefined;

  // Usage reporting and plan changes look the customer up by subject, so a
  // subject known only from metadata is mapped here. An existing mapping stands,
  // and an ended subscription does not claim one: the subject may have moved on
  // to another customer.
  if (subjectId && facts.stripeCustomerId && sub.status !== "canceled" && sub.status !== "incomplete_expired") {
    await ctx.db.insert(billingCustomer).values({ subjectId, stripeCustomerId: facts.stripeCustomerId, livemode: sub.livemode }).onConflictDoNothing();
  }

  const table = billingSubscription;
  const written = stored
    ? // A row stored while the attribution was clear keeps its subject, and still
      // follows Stripe. Otherwise a cancellation would never reach it, and the
      // subject would keep a plan that has ended.
      await ctx.db
        .update(table)
        .set({ ...facts, ...(subjectId ? { subjectId } : {}), version: stored.version + 1 })
        .where(and(eq(table.stripeSubscriptionId, sub.id), eq(table.version, stored.version)))
        .returning({ id: table.stripeSubscriptionId })
    : subjectId
      ? await ctx.db
          .insert(table)
          .values({ stripeSubscriptionId: sub.id, subjectId, ...facts })
          .onConflictDoNothing()
          .returning({ id: table.stripeSubscriptionId })
      : null;
  if (written?.length === 0) return null;
  if ("problem" in resolved) return { outcome: resolved.problem, subscriptionId: sub.id };
  return { outcome: "synced", subjectId: resolved.subjectId, subscriptionId: sub.id };
}

async function readStored(ctx: BillingContext, subscriptionId: string): Promise<StoredSubscription | undefined> {
  const [row] = await ctx.db.select().from(billingSubscription).where(eq(billingSubscription.stripeSubscriptionId, subscriptionId));
  return row;
}

/** Each round ends with at least one sync stored, so this many can run at once for one subscription. */
const MAX_SYNC_ROUNDS = 10;

/**
 * Fetches one subscription from Stripe and stores its current state.
 *
 * No transaction, lock or connection is held while Stripe answers. Instead the
 * row has a version: it is read before the fetch, and the write only goes
 * through if it is still the same. If another sync has written in between, this
 * one's answer may be the older of the two, so it is thrown away and Stripe is
 * asked again. The answer that is stored therefore always comes from a request
 * made after the previous one was stored, so an older state never replaces a
 * newer one.
 *
 * Throws SyncConflictError when it loses every round. A webhook then answers
 * 500, and Stripe sends the event again.
 */
export async function syncSubscription(
  ctx: BillingContext,
  subscriptionId: string
): Promise<SyncResult> {
  for (let round = 0; round < MAX_SYNC_ROUNDS; round++) {
    const stored = await readStored(ctx, subscriptionId);
    const sub = await ctx.stripe.subscriptions.retrieve(subscriptionId, {
      expand: ["latest_invoice", "customer"],
    });
    // A row stored before is followed to its end, also when someone removed the tag.
    if (!stored && !isOurs(ctx.config, sub.metadata)) return { outcome: "other_app", subscriptionId };
    const result = await storeSubscription(ctx, sub, stored, await describeSubscription(ctx, sub, stored));
    if (result) return result;
  }
  throw new SyncConflictError(subscriptionId);
}

/** Which of these subscriptions have a row. */
async function storedIds(ctx: BillingContext, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await ctx.db
    .select({ id: billingSubscription.stripeSubscriptionId })
    .from(billingSubscription)
    .where(inArray(billingSubscription.stripeSubscriptionId, ids));
  return new Set(rows.map((row) => row.id));
}

/**
 * Whether a subscription is another app's, from its metadata on an event or an
 * invoice. An invoice keeps the metadata of the time it was finalized, so a
 * stored subscription counts as this app's whatever that says. False when there
 * is no metadata at all.
 */
export async function isOtherAppsSubscription(ctx: BillingContext, subscriptionId: string, metadata: Stripe.Metadata | null | undefined): Promise<boolean> {
  if (!metadata || isOurs(ctx.config, metadata)) return false;
  return !(await storedIds(ctx, [subscriptionId])).has(subscriptionId);
}

function isResourceMissing(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === "resource_missing";
}

/**
 * This app's subscriptions of a customer, newest first, canceled ones included.
 * Those are the ones tagged with it, and any stored before. None for a customer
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
  const untagged = subs.filter((sub) => !isOurs(ctx.config, sub.metadata)).map((sub) => sub.id);
  const stored = await storedIds(ctx, untagged);
  return subs.filter((sub) => !untagged.includes(sub.id) || stored.has(sub.id));
}

/**
 * Re-syncs this app's subscriptions of a customer, canceled ones included. The
 * list API (read-after-write consistent, unlike search) supplies the ids; each
 * one is then fetched and stored through syncSubscription.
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

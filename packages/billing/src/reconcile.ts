import { and, eq } from "drizzle-orm";
import type Stripe from "stripe";
import { BillingError } from "./errors.js";
import { isOurs } from "./ownership.js";
import { billingLock } from "./locks.js";
import { billingCustomer, billingSubscription } from "./schema/postgres.js";
import { redact } from "./redact.js";
import { listSubscriptions, syncCustomerSubscriptions, syncSubscription, type SyncResult } from "./subscriptions.js";
import type { BillingContext } from "./types.js";

export interface ReconcileSummary {
  customers: number;
  subscriptions: number;
  unknownSubject: number;
  repairedCustomers: number;
  /** Subjects that had several tagged Stripe customers. */
  duplicateSubjects: number;
}

/** Some customers could not be synced. The others were; `summary` counts what was done. */
export class ReconcileError extends BillingError {
  override readonly name = "ReconcileError";
  constructor(
    readonly failures: { customerId: string; error: unknown }[],
    readonly summary: ReconcileSummary
  ) {
    const first = failures.slice(0, 5).map((f) => `${f.customerId}: ${redact(f.error instanceof Error ? f.error.message : String(f.error))}`);
    super(`${failures.length} customer failure(s) in reconcile. ${first.join("; ")}`);
  }
}

// These per-candidate checks run only for subjects with several tagged customers
// (after a lost mapping). Bounded-concurrency reconcile is a planned follow-up.
async function hasLiveSubscription(ctx: BillingContext, customerId: string): Promise<boolean> {
  return (await listSubscriptions(ctx, customerId)).some((s) => s.status !== "canceled" && s.status !== "incomplete_expired");
}

/** Among customers sharing a subject: one with a live subscription, else the oldest. */
async function chooseCustomer(candidates: Stripe.Customer[], isLive: (customerId: string) => Promise<boolean>): Promise<Stripe.Customer> {
  const oldestFirst = [...candidates].sort((a, b) => a.created - b.created);
  if (oldestFirst.length === 1) return oldestFirst[0]!;
  for (const customer of oldestFirst) {
    if (await isLive(customer.id)) return customer;
  }
  return oldestFirst[0]!;
}

function isResourceMissing(err: unknown): boolean {
  const e = err as { statusCode?: number; code?: string };
  return e?.statusCode === 404 && e?.code === "resource_missing";
}

/**
 * Local rows of a customer that Stripe did not list (the subscription or its
 * customer was deleted, for example with a test clock) are re-synced by id. If
 * Stripe answers 404 resource_missing, the row is deleted; any other failure
 * propagates and the row stays.
 */
async function removeVanishedSubscriptions(ctx: BillingContext, customerId: string, listed: Set<string>): Promise<void> {
  const local = await ctx.db
    .select({ id: billingSubscription.stripeSubscriptionId })
    .from(billingSubscription)
    .where(eq(billingSubscription.stripeCustomerId, customerId));
  for (const { id } of local) {
    if (listed.has(id)) continue;
    try {
      await syncSubscription(ctx, id);
    } catch (err) {
      if (!isResourceMissing(err)) throw err;
      await ctx.db.delete(billingSubscription).where(eq(billingSubscription.stripeSubscriptionId, id));
    }
  }
}

/** Syncs every subscription of a customer, listed by Stripe or only stored here. */
async function syncCustomer(ctx: BillingContext, customerId: string): Promise<SyncResult[]> {
  const results = await syncCustomerSubscriptions(ctx, customerId);
  await removeVanishedSubscriptions(ctx, customerId, new Set(results.map((r) => r.subscriptionId)));
  return results;
}

/**
 * Rebuilds the stored billing state from Stripe. Safe to run at any time; use
 * it on a schedule or whenever the local tables are suspected to be wrong.
 *
 * With `repairCustomers`, it also lists every Stripe customer and restores a
 * missing `billing_customer` row from the customer's `metadata.subject_id`.
 * Subscriptions of every tagged customer are synced, mapped or not. When the
 * mapped customer of a subject has no live subscription and exactly one other
 * customer of that subject has one, the mapping moves to that customer.
 * A customer that fails does not stop the others; ReconcileError is thrown at the end.
 * Customers and subscriptions of other apps in the account are left alone.
 * It uses the list APIs throughout, never search, which can lag behind writes.
 */
export async function reconcile(
  ctx: BillingContext,
  options: { repairCustomers?: boolean } = {}
): Promise<ReconcileSummary> {
  const summary: ReconcileSummary = { customers: 0, subscriptions: 0, unknownSubject: 0, repairedCustomers: 0, duplicateSubjects: 0 };

  const extraCustomerIds = new Set<string>();
  // The first failure of each customer.
  const failed = new Map<string, unknown>();

  if (options.repairCustomers) {
    const mapped = new Map(
      (await ctx.db.select({ subjectId: billingCustomer.subjectId, id: billingCustomer.stripeCustomerId }).from(billingCustomer)).map(
        (r) => [r.subjectId, r.id]
      )
    );
    // Group tagged customers by subject, mapped or not, since several can share one.
    const bySubject = new Map<string, Stripe.Customer[]>();
    for await (const customer of ctx.stripe.customers.list({ limit: 100 })) {
      const subjectId = customer.metadata?.subject_id;
      if (!subjectId || !isOurs(ctx.config, customer.metadata)) continue;
      bySubject.set(subjectId, [...(bySubject.get(subjectId) ?? []), customer]);
    }
    for (const [subjectId, candidates] of bySubject) {
      let current = candidates[0]!.id;
      const isLive = (customerId: string) => hasLiveSubscription(ctx, (current = customerId));
      try {
        if (candidates.length > 1) summary.duplicateSubjects++;
        const mappedId = mapped.get(subjectId);
        if (!mappedId) {
          const customer = await chooseCustomer(candidates, isLive);
          current = customer.id;
          const inserted = await ctx.db
            .insert(billingCustomer)
            .values({ subjectId, stripeCustomerId: customer.id, livemode: customer.livemode })
            .onConflictDoNothing()
            .returning({ id: billingCustomer.subjectId });
          summary.repairedCustomers += inserted.length;
          for (const c of candidates) extraCustomerIds.add(c.id);
          continue;
        }
        const others = candidates.filter((c) => c.id !== mappedId);
        if (others.length === 0) continue;
        for (const c of others) extraCustomerIds.add(c.id);
        if (await isLive(mappedId)) continue;
        const live: Stripe.Customer[] = [];
        for (const c of others) if (await isLive(c.id)) live.push(c);
        if (live.length === 1) {
          // First, so its canceled subscriptions are not left stale. If this fails the
          // mapping stays, because only the mapping may lead a later run to this customer.
          await syncCustomer(ctx, (current = mappedId));
          extraCustomerIds.add(mappedId);
          // Under the lock ensureCustomer takes, and only if the mapping still points
          // at the customer this decision was based on.
          await ctx.db.transaction(async (tx) => {
            await billingLock(tx, "customer:" + subjectId);
            await tx
              .update(billingCustomer)
              .set({ stripeCustomerId: live[0]!.id, livemode: live[0]!.livemode })
              .where(and(eq(billingCustomer.subjectId, subjectId), eq(billingCustomer.stripeCustomerId, mappedId)));
          });
        }
      } catch (error) {
        for (const c of candidates) extraCustomerIds.add(c.id);
        failed.set(current, error);
      }
    }
  }

  const customers = await ctx.db.select({ id: billingCustomer.stripeCustomerId }).from(billingCustomer);
  const ids = new Set([...customers.map((c) => c.id), ...extraCustomerIds]);
  for (const id of ids) {
    summary.customers++;
    try {
      for (const result of await syncCustomer(ctx, id)) {
        if (result.outcome === "synced") summary.subscriptions++;
        else if (result.outcome !== "other_app") summary.unknownSubject++;
      }
    } catch (error) {
      // The customers after this one still need their repair.
      if (!failed.has(id)) failed.set(id, error);
    }
  }
  if (failed.size > 0) throw new ReconcileError([...failed].map(([customerId, error]) => ({ customerId, error })), summary);
  return summary;
}

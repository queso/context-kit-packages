import type Stripe from "stripe";
import { monthStartUtc, type PlanStretch } from "./allowance.js";
import type { BillingContext } from "./types.js";

interface Proration {
  at: Date;
  /** Plan of the credited price. Undefined when Stripe listed no credit. */
  from?: string | null;
  /** Plan of the charged price. */
  to?: string | null;
}

/**
 * The plan changes Stripe has prorated on a subscription since `since`, oldest
 * first. A change leaves two invoice items, a credit for the old price and a
 * charge for the new one, and both periods start at the moment Stripe bills the
 * change from. A subscription has no such field itself.
 *
 * Empty when Stripe refuses the request (a restricted key without the
 * permission): the caller then uses the current time, and the sync goes on.
 */
async function proratedChanges(
  ctx: BillingContext,
  sub: Stripe.Subscription,
  since: Date,
  planOf: (price: Stripe.Price) => string | null
): Promise<Proration[]> {
  const customer = typeof sub.customer === "string" ? sub.customer : sub.customer.id;
  const changes = new Map<number, Proration>();
  try {
    for await (const item of ctx.stripe.invoiceItems.list({
      customer,
      created: { gte: Math.floor(since.getTime() / 1000) },
      limit: 100,
      expand: ["data.pricing.price_details.price"],
    })) {
      if (!item.proration || item.amount === 0 || item.parent?.subscription_details?.subscription !== sub.id) continue;
      const price = item.pricing?.price_details?.price;
      if (!price || typeof price === "string" || price.recurring?.usage_type === "metered") continue;
      const change = changes.get(item.period.start) ?? { at: new Date(item.period.start * 1000) };
      change[item.amount < 0 ? "from" : "to"] = planOf(price);
      changes.set(item.period.start, change);
    }
  } catch (err) {
    const status = (err as { statusCode?: unknown } | null)?.statusCode;
    if (status !== 400 && status !== 403) throw err;
    return [];
  }
  return [...changes.values()].filter((c) => c.to !== undefined).sort((a, b) => a.at.getTime() - b.at.getTime());
}

/** Adds an entry, in place of any at or after its time. */
function append(history: PlanStretch[], plan: string | null, from: Date): PlanStretch[] {
  const kept = history.filter((s) => Date.parse(s.from) < from.getTime());
  return kept.at(-1)?.plan === plan ? kept : [...kept, { plan, from: from.toISOString() }];
}

/** Drops what ended before the previous calendar month. */
function prune(history: PlanStretch[], now: Date): PlanStretch[] {
  const cutoff = monthStartUtc(now, -1).getTime();
  return history.filter((_, i) => i === history.length - 1 || Date.parse(history[i + 1]!.from) > cutoff);
}

/**
 * Brings a subscription's plan history up to date with its state in Stripe.
 * `stored` is what the last sync wrote and `plan` the plan it is on now. A
 * repeated or late sync of the same state returns the same history.
 *
 * - A new subscription starts at `start_date`, which is what Stripe bills from.
 *   An `incomplete` one is not paid yet, so it has no history until it is.
 * - A plan change starts where its proration starts. Without a proration (a
 *   change made with proration turned off, or a trial) it starts now.
 * - An ended one stops at `ended_at`, a paused trial at `trial_end`.
 */
export async function updatePlanHistory(
  ctx: BillingContext,
  sub: Stripe.Subscription,
  stored: PlanStretch[],
  plan: string | null,
  planOf: (price: Stripe.Price) => string | null,
  now: Date
): Promise<PlanStretch[]> {
  if (sub.status === "incomplete" || sub.status === "incomplete_expired") return stored;
  const ended = sub.status === "canceled" || sub.status === "paused";
  const last = stored.at(-1);
  if (ended && last && last.plan === null) return stored;
  if (!last && sub.status === "canceled") {
    // First seen after it ended. If its last invoice was not paid, it may never have started.
    const invoice = sub.latest_invoice;
    if (!invoice || typeof invoice === "string" || invoice.status !== "paid") return stored;
  }

  let history = stored;
  if (!last || last.plan !== plan) {
    const started = new Date(sub.start_date * 1000);
    const known = last ? new Date(last.from) : started;
    const previousMonth = monthStartUtc(now, -1);
    const changes = await proratedChanges(ctx, sub, known > previousMonth ? known : previousMonth, planOf);
    if (!last) {
      const first = changes[0];
      history = append([], first ? (first.from ?? null) : plan, started);
    }
    for (const change of changes) history = append(history, change.to!, change.at);
    if (history.at(-1)?.plan !== plan) history = append(history, plan, now);
  }
  if (sub.status === "canceled") history = append(history, null, sub.ended_at ? new Date(sub.ended_at * 1000) : now);
  if (sub.status === "paused") history = append(history, null, sub.trial_end ? new Date(sub.trial_end * 1000) : now);
  return prune(history, now);
}

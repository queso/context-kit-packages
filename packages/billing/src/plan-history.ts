import type Stripe from "stripe";
import { monthStartUtc, type PlanStretch } from "./allowance.js";
import type { BillingContext } from "./types.js";

/** What the last sync stored about a subscription. */
export interface StoredPlan {
  planHistory: PlanStretch[];
  status: string;
  basePriceId: string | null;
  currentPeriodStart: Date | null;
  endedAt: Date | null;
  syncedAt: Date;
}

/** What Stripe says about its plan now. */
export interface CurrentPlan {
  planKey: string | null;
  basePriceId: string | null;
  periodStart: Date | null;
}

const fromUnix = (seconds: number) => new Date(seconds * 1000);
const time = (s: PlanStretch) => Date.parse(s.from);
const stretch = (plan: string | null, from: Date): PlanStretch => ({ plan, from: from.toISOString() });

/** A history entry and when it was made. A later one replaces what an earlier one said about the time after it. */
interface Recorded {
  entry: PlanStretch;
  recordedAt: number;
}

/**
 * The plan changes Stripe has prorated on a subscription, in the order they
 * were made, and the plan before the first of them. A change leaves two invoice
 * items, a credit for the old price and a charge for the new one, and both
 * periods start at the moment Stripe bills the change from. A subscription has
 * no such field itself. Items for a price that is not a plan (an add-on, the
 * overage) are left out. An amount of 0, for the last minutes of a period or
 * with a 100% coupon, has no sign, so it counts as a charge for the current plan.
 *
 * Empty when Stripe refuses the request, for example for a restricted key
 * without the permission: a refusal must not stop the sync. A change is then
 * dated to the sync that sees it, until a later sync can read the items.
 */
async function proratedChanges(
  ctx: BillingContext,
  sub: Stripe.Subscription,
  since: Date,
  current: CurrentPlan,
  planOf: (price: Stripe.Price) => string | null
): Promise<{ before: string | undefined; changes: Recorded[] }> {
  let before: string | undefined;
  const changes: Recorded[] = [];
  try {
    // Newest first.
    for await (const item of ctx.stripe.invoiceItems.list({
      customer: typeof sub.customer === "string" ? sub.customer : sub.customer.id,
      created: { gte: Math.floor(since.getTime() / 1000) },
      limit: 100,
      expand: ["data.pricing.price_details.price"],
    })) {
      if (!item.proration || item.parent?.subscription_details?.subscription !== sub.id) continue;
      const price = item.pricing?.price_details?.price;
      const plan = price && typeof price !== "string" ? planOf(price) : null;
      if (plan === null || (item.amount === 0 && plan !== current.planKey)) continue;
      if (item.amount < 0) before = plan;
      else changes.unshift({ entry: stretch(plan, fromUnix(item.period.start)), recordedAt: item.date * 1000 });
    }
  } catch (err) {
    const status = (err as { statusCode?: unknown } | null)?.statusCode;
    if (status !== 400 && status !== 403 && status !== 404) throw err;
    return { before: undefined, changes: [] };
  }
  return { before, changes };
}

/** Adds an entry, in place of any at or after its time. */
function append(history: PlanStretch[], entry: PlanStretch): PlanStretch[] {
  const kept = history.filter((s) => time(s) < time(entry));
  return kept.length > 0 && kept.at(-1)!.plan === entry.plan ? kept : [...kept, entry];
}

/** Drops what ended before the previous calendar month. */
function prune(history: PlanStretch[], now: Date): PlanStretch[] {
  const cutoff = monthStartUtc(now, -1).getTime();
  return history.filter((_, i) => i === history.length - 1 || time(history[i + 1]!) > cutoff);
}

/**
 * When a subscription that ended or paused at `at` stopped counting: then, or
 * at the start of its last period when the renewal invoice for that period was
 * not paid. Other invoices, for example for a proration, do not decide this.
 */
async function endOf(ctx: BillingContext, sub: Stripe.Subscription, at: Date, periodStart: Date | null): Promise<Date> {
  for await (const invoice of ctx.stripe.invoices.list({ subscription: sub.id, limit: 100 })) {
    if (invoice.billing_reason !== "subscription_create" && invoice.billing_reason !== "subscription_cycle") continue;
    if (fromUnix(invoice.created) >= at) continue;
    return invoice.status !== "paid" && periodStart ? periodStart : at;
  }
  return at;
}

/**
 * Brings a subscription's plan history up to date with its state in Stripe.
 * Every sync reads the prorations again, so a repeated, late or missed one ends
 * with the same history.
 *
 * - A subscription starts at `start_date`, which is what Stripe bills from. An
 *   `incomplete` one is not paid yet, so it has no history until it is.
 * - A plan change starts where its proration starts. Without a proration (a
 *   change made with proration turned off, or a trial) it starts now.
 * - An ended one stops at `ended_at` and a paused one when it was paused, or
 *   earlier as endOf says.
 */
export async function updatePlanHistory(
  ctx: BillingContext,
  sub: Stripe.Subscription,
  stored: StoredPlan | undefined,
  current: CurrentPlan,
  planOf: (price: Stripe.Price) => string | null,
  now: Date
): Promise<PlanStretch[]> {
  let known = stored?.planHistory ?? [];
  if (sub.status === "incomplete" || sub.status === "incomplete_expired") return known;
  const previousMonth = monthStartUtc(now, -1);
  if (known.length > 0 && sub.ended_at && fromUnix(sub.ended_at) < previousMonth) return known;
  // The invoice of its last period can be paid after it ended, which moves the end.
  // An older entry without a plan is a pause or an unknown price, and stays.
  const last = known.at(-1);
  if (stored?.status === "canceled" && last?.plan === null && [stored.endedAt, stored.currentPeriodStart].some((d) => d?.getTime() === time(last))) {
    known = known.slice(0, -1);
  }

  const started = fromUnix(sub.start_date);
  // Every change before the last sync is known. The previous month is read again,
  // for a change that sync could not date.
  const since = known.length === 0 ? started : stored!.syncedAt < previousMonth ? stored!.syncedAt : previousMonth;
  const { before, changes } = await proratedChanges(ctx, sub, since, current, planOf);

  let first = known.length > 0 ? known : [stretch(before ?? current.planKey, started)];
  // The price is the same, so its plan was added to the config or renamed.
  const relabel = known.length > 0 && stored!.basePriceId === current.basePriceId && stored!.status !== "paused" && stored!.status !== "canceled";
  if (relabel) first = [...known.slice(0, -1), { ...known.at(-1)!, plan: current.planKey }];

  // On a tie Stripe's entries come last, so they win.
  const all = [...first.map((entry) => ({ entry, recordedAt: time(entry) })), ...changes].sort((a, b) => a.recordedAt - b.recordedAt);
  let history = all.reduce((kept, { entry }) => append(kept, entry), [] as PlanStretch[]);
  if (sub.status === "canceled") {
    const end = await endOf(ctx, sub, sub.ended_at ? fromUnix(sub.ended_at) : now, current.periodStart);
    history = append(history, stretch(null, end));
  } else if (sub.status === "paused") {
    if (history.at(-1)!.plan === null) return prune(history, now);
    const pausedAt = sub.status_details?.paused?.transitioned_at ?? sub.trial_end;
    const end = await endOf(ctx, sub, pausedAt ? fromUnix(pausedAt) : now, current.periodStart);
    history = append(history, stretch(null, end));
  } else if (history.at(-1)!.plan !== current.planKey) {
    history = append(history, stretch(current.planKey, now));
  }
  return prune(history, now);
}

import type Stripe from "stripe";
import { monthStartUtc, type PlanStretch } from "./allowance.js";
import type { BillingContext } from "./types.js";

/** What the last sync stored about a subscription. */
export interface StoredPlan {
  planHistory: PlanStretch[];
  status: string;
  basePriceId: string | null;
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

/**
 * The plan changes Stripe has prorated on a subscription, oldest first, and the
 * plan before the first of them. A change leaves two invoice items, a credit
 * for the old price and a charge for the new one, and both periods start at the
 * moment Stripe bills the change from. A subscription has no such field itself.
 * Items for a price that is not a plan (an add-on, the overage) are left out.
 *
 * Empty when Stripe refuses the request, for example for a restricted key
 * without the permission: a refusal must not stop the sync. A change is then
 * dated to the sync that sees it, until a later sync can read the items.
 */
async function proratedChanges(
  ctx: BillingContext,
  sub: Stripe.Subscription,
  since: Date,
  planOf: (price: Stripe.Price) => string | null
): Promise<{ before: string | undefined; changes: PlanStretch[] }> {
  const credits: PlanStretch[] = [];
  const charges: PlanStretch[] = [];
  try {
    for await (const item of ctx.stripe.invoiceItems.list({
      customer: typeof sub.customer === "string" ? sub.customer : sub.customer.id,
      created: { gte: Math.floor(since.getTime() / 1000) },
      limit: 100,
      expand: ["data.pricing.price_details.price"],
    })) {
      if (!item.proration || item.amount === 0 || item.parent?.subscription_details?.subscription !== sub.id) continue;
      const price = item.pricing?.price_details?.price;
      const plan = price && typeof price !== "string" ? planOf(price) : null;
      if (plan !== null) (item.amount < 0 ? credits : charges).push(stretch(plan, fromUnix(item.period.start)));
    }
  } catch (err) {
    const status = (err as { statusCode?: unknown } | null)?.statusCode;
    if (status !== 400 && status !== 403 && status !== 404) throw err;
    return { before: undefined, changes: [] };
  }
  const oldestFirst = (a: PlanStretch, b: PlanStretch) => time(a) - time(b);
  return { before: credits.sort(oldestFirst)[0]?.plan ?? undefined, changes: charges.sort(oldestFirst) };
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
 * When an ended subscription stopped counting: `ended_at`, or the start of its
 * last period when the invoice for that period was not paid. An invoice made
 * by the cancellation itself is for something else.
 */
function endOf(sub: Stripe.Subscription, periodStart: Date | null, now: Date): Date {
  const ended = sub.ended_at ?? Math.floor(now.getTime() / 1000);
  const invoice = typeof sub.latest_invoice === "object" ? sub.latest_invoice : null;
  const forPeriod = invoice && invoice.created < ended && ["subscription_create", "subscription_cycle"].includes(invoice.billing_reason ?? "");
  return forPeriod && invoice.status !== "paid" && periodStart ? periodStart : fromUnix(ended);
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
 * - An ended one stops as endOf says, a paused trial at `trial_end`.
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
  // Its last invoice can be paid after it ended, which moves the end.
  if (stored?.status === "canceled" && known.at(-1)?.plan === null) known = known.slice(0, -1);

  const started = fromUnix(sub.start_date);
  // Every change before the last sync is known. The previous month is read again,
  // for a change that sync could not date.
  const since = known.length === 0 ? started : stored!.syncedAt < previousMonth ? stored!.syncedAt : previousMonth;
  const { before, changes } = await proratedChanges(ctx, sub, since, planOf);

  let first = known.length > 0 ? known : [stretch(before ?? current.planKey, started)];
  // The price is the same, so its plan was added to the config or renamed.
  const relabel = known.length > 0 && stored!.basePriceId === current.basePriceId && stored!.status !== "paused" && stored!.status !== "canceled";
  if (relabel) first = [...known.slice(0, -1), { ...known.at(-1)!, plan: current.planKey }];

  // Stripe's entries come last at the same time, so they win.
  const all = [...first, ...changes].sort((a, b) => time(a) - time(b));
  let history = all.reduce(append, [] as PlanStretch[]);
  if (sub.status === "canceled") return prune(append(history, stretch(null, endOf(sub, current.periodStart, now))), now);
  if (sub.status === "paused") return prune(append(history, stretch(null, sub.trial_end ? fromUnix(sub.trial_end) : now)), now);
  if (history.at(-1)!.plan !== current.planKey) history = append(history, stretch(current.planKey, now));
  return prune(history, now);
}

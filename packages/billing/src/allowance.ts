import { hasPlan } from "./config.js";
import type { BillingConfig } from "./types.js";

/** From `from` on, the subscription was on `plan`, until the next entry. Null: it had ended, was paused, or its price is not a plan. */
export interface PlanStretch {
  plan: string | null;
  /** ISO 8601, UTC. */
  from: string;
}

/** What one subscription contributes to a month's allowance. */
export interface Holding {
  /** Oldest first. The last entry is taken to hold until `cancelAt`, or for good. */
  history: PlanStretch[];
  cancelAt: Date | null;
  /** Time from here on does not count, because its invoice is unpaid and the grace period is over. */
  unpaidFrom: Date | null;
}

export const monthStartUtc = (at: Date, offset = 0): Date => new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + offset, 1));

/** The units a holding includes at one moment, or null while it is on no plan. */
function unitsAt(config: BillingConfig, holding: Holding, time: number): number | null {
  if (holding.cancelAt && time >= holding.cancelAt.getTime()) return null;
  if (holding.unpaidFrom && time >= holding.unpaidFrom.getTime()) return null;
  const plan = holding.history.filter((s) => Date.parse(s.from) <= time).at(-1)?.plan ?? null;
  return hasPlan(config, plan) ? config.plans[plan]!.includedUnits : null;
}

/**
 * A subject's allowance for the UTC calendar month of `now`: the included units
 * of the plans it held, each weighted by its share of the month, rounded down
 * once at the end. The current plan is taken to hold until the end of the
 * month, or until its scheduled cancellation. Time without a subscription
 * counts as the fallback plan, or as zero without one. Where two subscriptions
 * overlap, the larger plan counts, as it does in the entitlement.
 */
export function proratedAllowance(config: BillingConfig, holdings: Holding[], now: Date): number {
  const [start, end] = [monthStartUtc(now).getTime(), monthStartUtc(now, 1).getTime()];
  const fallback = config.fallbackPlan === null ? 0 : config.plans[config.fallbackPlan]!.includedUnits;
  const changes = holdings
    .flatMap((h) => [...h.history.map((s) => Date.parse(s.from)), h.cancelAt?.getTime(), h.unpaidFrom?.getTime()])
    .filter((t): t is number => t !== undefined && t > start && t < end);
  const times = [...new Set([start, ...changes, end])].sort((a, b) => a - b);

  // Units times milliseconds passes 2^53 for plans of a few million units.
  let total = 0n;
  times.slice(0, -1).forEach((from, i) => {
    const held = holdings.map((h) => unitsAt(config, h, from)).filter((u) => u !== null);
    total += BigInt(held.length > 0 ? Math.max(...held) : fallback) * BigInt(times[i + 1]! - from);
  });
  return Number(total / BigInt(end - start));
}

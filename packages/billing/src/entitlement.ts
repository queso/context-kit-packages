import { eq } from "drizzle-orm";
import { proratedAllowance, type Holding } from "./allowance.js";
import { hasPlan } from "./config.js";
import { billingSubscription } from "./schema/postgres.js";
import type { BillingConfig, BillingContext } from "./types.js";

export type SubscriptionRow = typeof billingSubscription.$inferSelect;

export type EntitlementReason =
  /** A paying subscription in good standing (active or trialing). */
  | "subscription"
  /** past_due, still inside the grace period. */
  | "grace"
  /** past_due and the grace period has ended: the fallback plan applies. */
  | "grace_expired"
  /** unpaid, canceled, incomplete, incomplete_expired or paused. */
  | "inactive"
  /** A live subscription whose price is not a plan in the config. */
  | "unknown_plan"
  | "no_subscription";

export interface EntitlementSubscription {
  id: string;
  status: string;
  planKey: string | null;
  currentPeriodStart: Date | null;
  currentPeriodEnd: Date | null;
  cancelAt: Date | null;
  trialEnd: Date | null;
  /** For past_due: when the paid plan stops applying. */
  graceEndsAt: Date | null;
}

interface EntitlementBase {
  subjectId: string;
  reason: EntitlementReason;
  /** The subscription the answer is based on, if any. */
  subscription: EntitlementSubscription | null;
  /**
   * The units the subject may use in the current UTC calendar month. Compare the
   * month's usage with this, not with `includedUnits`: it differs in a month
   * in which the plan started, changed or ended (see `allowance` in the config).
   */
  allowance: number;
}

/** A plan applies: the one paid for, or the config's `fallbackPlan`. */
export interface PlanEntitlement<Plan extends string = string> extends EntitlementBase {
  /** The plan whose limits apply right now. */
  plan: Plan;
  /** What the plan includes in a full month, for display. */
  includedUnits: number;
  /** True when a paid plan applies (including inside the grace period). */
  paid: boolean;
}

/** No qualifying subscription, and the config has no `fallbackPlan`. `reason` says why. */
export interface NoPlanEntitlement extends EntitlementBase {
  plan: null;
  includedUnits: 0;
  paid: false;
}

/** `plan === null` narrows to NoPlanEntitlement. */
export type Entitlement<Plan extends string = string> = PlanEntitlement<Plan> | NoPlanEntitlement;

const DAY_MS = 86_400_000;
const GOOD_STANDING = new Set(["active", "trialing"]);

interface Candidate {
  row: SubscriptionRow;
  reason: EntitlementReason;
  plan: string | null;
  graceEndsAt: Date | null;
}

function evaluate(config: BillingConfig, row: SubscriptionRow, now: Date): Candidate {
  // Without a recorded start, the period start bounds the grace period. It does
  // not move on a re-sync, unlike syncedAt, which is the last resort so a
  // past_due row never gets unlimited grace.
  const graceStart = row.pastDueSince ?? row.currentPeriodStart ?? row.syncedAt;
  const graceEndsAt =
    row.status === "past_due" ? new Date(graceStart.getTime() + config.gracePeriodDays * DAY_MS) : null;
  const known = hasPlan(config, row.planKey);

  let reason: EntitlementReason;
  if (GOOD_STANDING.has(row.status)) reason = "subscription";
  else if (row.status === "past_due") {
    reason = graceEndsAt !== null && now < graceEndsAt ? "grace" : "grace_expired";
  } else reason = "inactive";

  if ((reason === "subscription" || reason === "grace") && !known) reason = "unknown_plan";
  const paid = reason === "subscription" || reason === "grace";
  return { row, reason, plan: paid ? row.planKey : null, graceEndsAt };
}

/** What a stored subscription adds to the month's allowance. */
export function holdingOf(config: BillingConfig, row: SubscriptionRow, now: Date): Holding {
  // The invoice of the current period is unpaid and grace is over, so that period does not count.
  const unpaid = row.status === "unpaid" || evaluate(config, row, now).reason === "grace_expired";
  return { history: row.planHistory, cancelAt: row.cancelAt, unpaidFrom: unpaid ? (row.currentPeriodStart ?? new Date(0)) : null };
}

/**
 * Decides which plan's limits apply to a subject, from its stored subscription
 * rows. Pure, so it can be tested and reused without a database.
 *
 * It only answers what the limits are now. It never stops work already
 * running: an app gates new work on this answer and lets running work finish.
 */
export function resolveEntitlement(
  config: BillingConfig,
  subjectId: string,
  rows: SubscriptionRow[],
  now: Date
): Entitlement {
  const candidates = rows.map((r) => evaluate(config, r, now));
  const paid = candidates
    .filter((c) => c.plan !== null)
    .sort(
      (a, b) =>
        config.plans[b.plan!]!.includedUnits - config.plans[a.plan!]!.includedUnits ||
        (b.row.currentPeriodEnd?.getTime() ?? 0) - (a.row.currentPeriodEnd?.getTime() ?? 0)
    );

  // With no paid candidate, report the most relevant unpaid one so the app can
  // say why (grace ended, canceled, unknown price).
  const order: EntitlementReason[] = ["unknown_plan", "grace_expired", "inactive"];
  const chosen =
    paid[0] ??
    [...candidates].sort(
      (a, b) =>
        order.indexOf(a.reason) - order.indexOf(b.reason) ||
        b.row.syncedAt.getTime() - a.row.syncedAt.getTime()
    )[0];

  const plan = chosen?.plan ?? config.fallbackPlan;
  const includedUnits = plan === null ? 0 : config.plans[plan]!.includedUnits;
  const base: EntitlementBase = {
    subjectId,
    allowance:
      config.allowance === "full" ? includedUnits : proratedAllowance(config, rows.map((r) => holdingOf(config, r, now)), now),
    reason: chosen?.reason ?? "no_subscription",
    subscription: chosen
      ? {
          id: chosen.row.stripeSubscriptionId,
          status: chosen.row.status,
          planKey: chosen.row.planKey,
          currentPeriodStart: chosen.row.currentPeriodStart,
          currentPeriodEnd: chosen.row.currentPeriodEnd,
          cancelAt: chosen.row.cancelAt,
          trialEnd: chosen.row.trialEnd,
          graceEndsAt: chosen.graceEndsAt,
        }
      : null,
  };
  if (plan === null) return { ...base, plan: null, includedUnits: 0, paid: false };
  return { ...base, plan, includedUnits, paid: chosen?.plan != null };
}

/**
 * The plan-gating read: which plan applies to the subject now. Reads only the
 * local tables, never Stripe, so it is cheap enough to call on every request.
 */
export async function getEntitlement(ctx: BillingContext, subjectId: string): Promise<Entitlement> {
  const rows = await ctx.db
    .select()
    .from(billingSubscription)
    .where(eq(billingSubscription.subjectId, subjectId));
  return resolveEntitlement(ctx.config, subjectId, rows, ctx.now?.() ?? new Date());
}

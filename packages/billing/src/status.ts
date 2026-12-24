import { getEntitlement, type EntitlementReason } from "./entitlement.js";
import type { BillingContext } from "./types.js";

/** What a billing page shows about a subject's plan. Usage totals are in the app's own ledger. */
export interface BillingStatus<Plan extends string = string> {
  subjectId: string;
  /** The plan whose limits apply now: the paid one or the config's `fallbackPlan`. Null when there is none. */
  plan: Plan | null;
  /** What the plan includes in a full month. 0 when `plan` is null. */
  includedUnits: number;
  /** The units for this calendar month. Differs from `includedUnits` when the plan started, changed or ended in it. */
  allowance: number;
  /** True when a paid plan applies, also inside the grace period. */
  paid: boolean;
  /** Why this plan, or none, applies. */
  reason: EntitlementReason;
  /** Stripe's status of the subscription (`active`, `past_due`, `canceled`, ...), or null when there never was one. */
  status: string | null;
  currentPeriodStart: Date | null;
  currentPeriodEnd: Date | null;
  /** When the subscription ends, if a cancellation is scheduled. */
  cancelAt: Date | null;
  /** True while a payment is overdue and the paid plan still applies. */
  inGracePeriod: boolean;
  /** For a `past_due` subscription, when the paid plan stops applying. In the past once it has. */
  graceEndsAt: Date | null;
}

/**
 * The read for an app's billing page. It is getEntitlement's answer in one flat
 * object, so the page and the plan gate cannot disagree. Reads only the local
 * tables, never Stripe.
 */
export async function getBillingStatus(ctx: BillingContext, subjectId: string): Promise<BillingStatus> {
  const { plan, includedUnits, allowance, paid, reason, subscription } = await getEntitlement(ctx, subjectId);
  return {
    subjectId,
    plan,
    includedUnits,
    allowance,
    paid,
    reason,
    status: subscription?.status ?? null,
    currentPeriodStart: subscription?.currentPeriodStart ?? null,
    currentPeriodEnd: subscription?.currentPeriodEnd ?? null,
    cancelAt: subscription?.cancelAt ?? null,
    inGracePeriod: reason === "grace",
    graceEndsAt: subscription?.graceEndsAt ?? null,
  };
}

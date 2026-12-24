import { BillingConfigError, BillingError } from "./errors.js";
import type { BillingConfig, PlanDefinition } from "./types.js";

function isNonNegativeInteger(n: number): boolean {
  return Number.isInteger(n) && n >= 0;
}

/**
 * Checks a billing config once at startup. Throws with the offending key so a
 * typo in a plan table fails the deploy rather than a customer's checkout.
 */
export function validateConfig(config: BillingConfig): BillingConfig {
  // Part of idempotency keys and meter event identifiers, where ":" and "." end it, and which have a maximum length.
  if (typeof config.app !== "string" || !/^[a-z0-9_-]{1,32}$/.test(config.app)) {
    throw new BillingConfigError("billing config: app must be 1 to 32 lowercase letters, digits, - or _");
  }
  const plans = Object.entries(config.plans);
  const fallback: unknown = config.fallbackPlan;
  if (fallback !== null && typeof fallback !== "string") {
    throw new BillingConfigError("billing config: fallbackPlan must be a key of plans, or null when there is no free tier");
  }
  if (fallback !== null && !hasPlan(config, fallback)) {
    throw new BillingConfigError(`billing config: fallbackPlan "${fallback}" is not one of plans`);
  }

  const lookupKeys = new Map<string, string>();
  lookupKeys.set(config.overage.priceLookupKey, "overage");

  for (const [key, plan] of plans) {
    if (!isNonNegativeInteger(plan.includedUnits)) {
      throw new BillingConfigError(`billing config: plans.${key}.includedUnits must be a non-negative integer`);
    }
    if (key === config.fallbackPlan) {
      if (plan.priceLookupKey !== undefined) {
        throw new BillingConfigError(`billing config: the fallback plan "${key}" must not have a priceLookupKey`);
      }
      continue;
    }
    if (!plan.priceLookupKey) {
      throw new BillingConfigError(`billing config: plan "${key}" needs a priceLookupKey`);
    }
    const clash = lookupKeys.get(plan.priceLookupKey);
    if (clash) {
      throw new BillingConfigError(
        `billing config: lookup key "${plan.priceLookupKey}" is used by both "${clash}" and "${key}"`
      );
    }
    lookupKeys.set(plan.priceLookupKey, key);
  }

  if (!isNonNegativeInteger(config.gracePeriodDays)) {
    throw new BillingConfigError("billing config: gracePeriodDays must be a non-negative integer");
  }
  if (config.allowance !== undefined && config.allowance !== "prorated" && config.allowance !== "full") {
    throw new BillingConfigError('billing config: allowance must be "prorated" or "full"');
  }
  const graceHours = config.invoiceGraceHours ?? 1;
  if (!isNonNegativeInteger(graceHours) || graceHours > 72) {
    throw new BillingConfigError("billing config: invoiceGraceHours must be an integer from 0 to 72");
  }
  return config;
}

/** Whether `key` is one of the config's own plans. Plan keys can come from a form, so inherited names do not count. */
export function hasPlan(config: BillingConfig, key: string | null): key is string {
  return key !== null && Object.hasOwn(config.plans, key);
}

/** Thrown for a plan key that is not a plan the subject can buy: not in the config, or the fallback plan. */
export class UnknownPlanError extends BillingError {
  override readonly name = "UnknownPlanError";
  constructor(readonly plan: string) {
    super(`"${plan}" is not a plan that can be bought`);
  }
}

/** The price lookup key of a plan the subject can buy. */
export function lookupKeyForPlan(config: BillingConfig, key: string): string {
  const lookupKey = hasPlan(config, key) && key !== config.fallbackPlan ? config.plans[key]!.priceLookupKey : undefined;
  if (!lookupKey) throw new UnknownPlanError(key);
  return lookupKey;
}

/** The plan key whose `priceLookupKey` matches, or undefined. */
export function planForLookupKey(
  config: BillingConfig,
  lookupKey: string | null | undefined
): string | undefined {
  if (!lookupKey) return undefined;
  return Object.entries(config.plans).find(
    ([, plan]: [string, PlanDefinition]) => plan.priceLookupKey === lookupKey
  )?.[0];
}

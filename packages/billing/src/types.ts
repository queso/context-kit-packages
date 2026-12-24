import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import type Stripe from "stripe";
import type { BillingErrorContext } from "./on-error.js";

/**
 * Any Drizzle Postgres database: postgres-js, node-postgres, PGlite, Neon.
 * The billing tables must be part of the app's schema (see `./schema/postgres`).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type BillingDb = PgDatabase<PgQueryResultHKT, any>;

export interface PlanDefinition {
  /** Credits (or other units) included in a full calendar month. A non-negative integer. */
  includedUnits: number;
  /**
   * Lookup key of the plan's monthly licensed Stripe price. Every plan has one
   * except `fallbackPlan`, which nobody pays for.
   */
  priceLookupKey?: string;
}

/** `Plan` is the union of the plan keys, which `createBilling` reads from `plans`. */
export interface BillingConfig<Plan extends string = string> {
  /**
   * A short name for this app: 1 to 32 lowercase letters, digits, `-` or `_`.
   * Every Stripe object the package creates carries it in its metadata, as
   * `context_kit_billing`. Objects without it, or with another app's name, are
   * ignored, so several apps can share one Stripe account. Do not change it once
   * customers exist: the package would no longer recognise their objects.
   */
  app: string;
  /** Every plan the app offers, keyed by the app's own plan key. */
  plans: Record<Plan, PlanDefinition>;
  /**
   * The plan a subject is on without a qualifying subscription: a key of `plans`
   * for an app with a free tier, or `null` for an app without one. With `null`,
   * such a subject has no plan and no included units.
   */
  fallbackPlan: NoInfer<Plan> | null;
  overage: {
    /** Lookup key of the metered per-unit price that bills usage above the allowance. */
    priceLookupKey: string;
    /** `event_name` of the Stripe Billing Meter the overage price uses. */
    meterEventName: string;
  };
  /** Days a `past_due` subscription keeps its paid plan, counted from the unpaid invoice's finalization. */
  gracePeriodDays: number;
  /**
   * The Stripe account's invoice finalization grace period, in hours. Usage older
   * than the current period start minus this window can no longer reach an
   * invoice. Stripe's default is 1 hour; the maximum is 72. Set it an hour below
   * the account's value: Stripe processes meter events after accepting them, so
   * one sent in the last minutes can miss the invoice.
   */
  invoiceGraceHours?: number;
  /**
   * How many units a subject gets in a month in which its plan started, changed
   * or ended. `"prorated"` (the default) weighs each plan by the share of the
   * month it was held, as Stripe does with the price. `"full"` always gives the
   * whole `includedUnits` of the current plan, also to a customer who paid for
   * its last day.
   */
  allowance?: "prorated" | "full";
  /** Turn on Stripe Tax in Checkout. Off by default; see the README before enabling. */
  automaticTax?: boolean;
}

export interface BillingContext {
  db: BillingDb;
  stripe: Stripe;
  config: BillingConfig;
  /** The mode of the Stripe key, when known. Webhook events of the other mode are refused. */
  livemode?: boolean;
  /** Called with every failure, for the app's logger. See `CreateBillingOptions`. */
  onError?: (error: unknown, context: BillingErrorContext) => unknown;
  /** Injected clock for tests. Defaults to `() => new Date()`. */
  now?: () => Date;
}

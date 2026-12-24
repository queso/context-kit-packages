/**
 * Drizzle schema for PostgreSQL (postgres-js, node-postgres, PGlite, ...).
 *
 * Consumers re-export these tables from their own schema so Drizzle Kit
 * picks them up:
 *
 * ```ts
 * // db/schema.ts
 * export * from "@context-kit/billing/schema/postgres";
 * ```
 *
 * Then run `bun run db:generate` to emit the migration. The app owns the
 * migration history, so a package upgrade that changes a table surfaces as a
 * generated migration.
 *
 * Ids from Stripe and the app's subject id are `text`. Times are `timestamptz`
 * because billing periods are compared across time zones.
 */

import { pgTable, text, timestamp, boolean, bigint, integer, index, jsonb } from "drizzle-orm/pg-core";
import type { PlanStretch } from "../allowance.js";

const tz = { withTimezone: true } as const;

/** One row per billing subject (the thing that pays), mapped to one Stripe Customer. */
export const billingCustomer = pgTable("billing_customer", {
  subjectId: text("subject_id").primaryKey(),
  stripeCustomerId: text("stripe_customer_id").notNull().unique(),
  livemode: boolean("livemode").notNull(),
  createdAt: timestamp("created_at", tz).defaultNow().notNull(),
});

/**
 * The last state of each Stripe subscription, as fetched from the API. Rows are
 * replaced wholesale on every sync, never patched from webhook payloads. Only
 * `plan_history` builds on what was stored before.
 */
export const billingSubscription = pgTable(
  "billing_subscription",
  {
    stripeSubscriptionId: text("stripe_subscription_id").primaryKey(),
    subjectId: text("subject_id").notNull(),
    stripeCustomerId: text("stripe_customer_id").notNull(),
    status: text("status").notNull(),
    /** Plan key from the app's config, or null when the base price is not a known plan. */
    planKey: text("plan_key"),
    /**
     * The plans it was on and since when, oldest first, back to the start of the
     * previous calendar month. The month's allowance is computed from it. Empty
     * until the first payment succeeds.
     */
    planHistory: jsonb("plan_history").$type<PlanStretch[]>().notNull(),
    basePriceId: text("base_price_id"),
    overagePriceId: text("overage_price_id"),
    /** The base price's recurring interval. The usage reporter supports only month x 1. */
    billingInterval: text("billing_interval"),
    billingIntervalCount: integer("billing_interval_count"),
    currentPeriodStart: timestamp("current_period_start", tz),
    currentPeriodEnd: timestamp("current_period_end", tz),
    cancelAt: timestamp("cancel_at", tz),
    /** When it ended. Before current_period_end, it was canceled immediately and Stripe discarded the period's metered usage. */
    endedAt: timestamp("ended_at", tz),
    trialEnd: timestamp("trial_end", tz),
    /** When the unpaid invoice was finalized; the grace period counts from here. */
    pastDueSince: timestamp("past_due_since", tz),
    livemode: boolean("livemode").notNull(),
    /** Goes up with every write. A sync only writes over the version it read before asking Stripe. */
    version: integer("version").default(1).notNull(),
    syncedAt: timestamp("synced_at", tz).notNull(),
  },
  (table) => [index("billing_subscription_subject_idx").on(table.subjectId)]
);

/** Every Stripe event delivered to the webhook, so repeats are recognised. */
export const billingWebhookEvent = pgTable("billing_webhook_event", {
  stripeEventId: text("stripe_event_id").primaryKey(),
  type: text("type").notNull(),
  objectId: text("object_id"),
  receivedAt: timestamp("received_at", tz).defaultNow().notNull(),
  processedAt: timestamp("processed_at", tz),
  /** What became of it: processed, ignored (another app's, or nothing to do), or subject_mismatch. Null until processed. */
  outcome: text("outcome"),
  lastError: text("last_error"),
});

/**
 * Meter-event outbox. One row per usage source (for OKtoMerge, one ledger run),
 * so a source is reported to Stripe at most once.
 *
 * status: pending, sent, skipped (value 0), late (its invoice was already
 * finalized), needs_review (still unsent after Stripe's dedup window may have
 * passed), failed (Stripe rejected this row's own data, or it can never be billed).
 */
export const billingUsageReport = pgTable(
  "billing_usage_report",
  {
    sourceId: text("source_id").primaryKey(),
    /** The meter event's `identifier` in Stripe: the app and the source id, or a hash of it when that is too long. */
    identifier: text("identifier").notNull(),
    subjectId: text("subject_id").notNull(),
    eventName: text("event_name").notNull(),
    value: bigint("value", { mode: "number" }).notNull(),
    occurredAt: timestamp("occurred_at", tz).notNull(),
    status: text("status").notNull(),
    attempts: integer("attempts").default(0).notNull(),
    firstAttemptAt: timestamp("first_attempt_at", tz),
    lastError: text("last_error"),
    /** Set while a reporter is sending the row. Another reporter may take it over once it expires. */
    leaseId: text("lease_id"),
    leaseExpiresAt: timestamp("lease_expires_at", tz),
    sentAt: timestamp("sent_at", tz),
    createdAt: timestamp("created_at", tz).defaultNow().notNull(),
  },
  (table) => [
    index("billing_usage_report_status_idx").on(table.status, table.createdAt),
    index("billing_usage_report_identifier_idx").on(table.identifier),
    index("billing_usage_report_subject_idx").on(table.subjectId, table.occurredAt),
  ]
);

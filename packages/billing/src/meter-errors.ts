import { and, eq, gt, inArray } from "drizzle-orm";
import type Stripe from "stripe";
import { billingUsageReport } from "./schema/postgres.js";
import type { BillingDb } from "./types.js";
import { identifierFromIdempotencyKey, isOwnIdentifier } from "./usage.js";
import { redact } from "./redact.js";

/**
 * Stripe validates meter events after answering 200, and reports the invalid
 * ones only through these two events. Both exist only as thin events.
 */
export const METER_ERROR_EVENTS = [
  "v1.billing.meter.error_report_triggered",
  "v1.billing.meter.no_meter_found",
] as const;

export type MeterErrorNotification =
  | Stripe.Events.V1BillingMeterErrorReportTriggeredEventNotification
  | Stripe.Events.V1BillingMeterNoMeterFoundEventNotification;

type MeterErrorData = Stripe.Events.V1BillingMeterErrorReportTriggeredEvent["data"];

export function isMeterErrorNotification(n: Stripe.V2.Core.EventNotification): n is MeterErrorNotification {
  return (METER_ERROR_EVENTS as readonly string[]).includes(n.type);
}

/**
 * The meter event a sample error is about, by its identifier. Stripe's docs show the meter event's
 * identifier in `request.identifier`; stripe-node describes that field as the
 * request's idempotency key, and another example in the docs has
 * `request.idempotency_key`. Our key contains the identifier, so either gives it.
 */
function sampleIdentifier(request: unknown): string | null {
  const { identifier, idempotency_key } = (request ?? {}) as { identifier?: unknown; idempotency_key?: unknown };
  const named = [identifier, idempotency_key].find((v): v is string => typeof v === "string" && v !== "");
  return named === undefined ? null : (identifierFromIdempotencyKey(named) ?? named);
}

/** Whether a sample in the report is about a meter event of this app. */
export function namesOwnEvent(app: string, data: MeterErrorData): boolean {
  return data.reason.error_types.some((type) =>
    type.sample_errors.some((sample) => isOwnIdentifier(app, sampleIdentifier(sample.request) ?? ""))
  );
}

/** A usage row an error report turned into a failure. */
export interface FailedUsage {
  sourceId: string;
  subjectId: string;
  reason: string;
}

/**
 * Marks the outbox rows an error report names as `failed`, with Stripe's
 * reason. Only rows that were sent to Stripe can change: a row that was never
 * attempted, or is already `late`, `skipped` or `failed`, stays as it is.
 *
 * Clearing the lease means a reporter still waiting for its 200 cannot
 * overwrite the failure with `sent`.
 *
 * Every app that shares the Stripe account gets the same reports, so samples of
 * another app's events are left out. `ours` is false when nothing else is left.
 * A report about another app's meter should not get here: see `namesOwnEvent`.
 * `note` counts the errors that match no row: Stripe names only samples of each.
 */
export async function applyMeterErrors(
  db: BillingDb,
  app: string,
  data: MeterErrorData
): Promise<{ ours: boolean; note: string | null; failed: FailedUsage[] }> {
  let ours = data.reason.error_types.length === 0;
  let unmatched = 0;
  const notes: string[] = [];
  const failed: FailedUsage[] = [];
  for (const type of data.reason.error_types) {
    const messages = new Map<string, string>();
    let othersSamples = 0;
    for (const sample of type.sample_errors) {
      const identifier = sampleIdentifier(sample.request);
      if (identifier === null) continue;
      if (isOwnIdentifier(app, identifier)) messages.set(identifier, sample.error_message);
      else othersSamples++;
    }
    // Stripe lists only samples, so errors beyond them may still be this app's.
    if (othersSamples > 0 && othersSamples >= type.error_count) continue;
    ours = true;
    const attempted =
      messages.size === 0
        ? []
        : await db
            .select({ identifier: billingUsageReport.identifier, sourceId: billingUsageReport.sourceId, subjectId: billingUsageReport.subjectId })
            .from(billingUsageReport)
            .where(and(inArray(billingUsageReport.identifier, [...messages.keys()]), gt(billingUsageReport.attempts, 0)));
    for (const { identifier, sourceId, subjectId } of attempted) {
      const reason = redact(`${type.code}: ${messages.get(identifier)}`);
      const changed = await db
        .update(billingUsageReport)
        .set({ status: "failed", lastError: reason, leaseId: null, leaseExpiresAt: null })
        .where(
          and(
            eq(billingUsageReport.sourceId, sourceId),
            inArray(billingUsageReport.status, ["pending", "sent", "needs_review"])
          )
        )
        .returning({ sourceId: billingUsageReport.sourceId });
      if (changed.length > 0) failed.push({ sourceId, subjectId, reason });
    }
    const missing = type.error_count - othersSamples - attempted.length;
    if (missing > 0) {
      unmatched += missing;
      notes.push(`${type.code}: ${missing}`);
    }
  }
  const note = unmatched === 0 ? null : `${unmatched} of ${data.reason.error_count} meter errors match no usage row (${notes.join(", ")})`;
  return { ours, note, failed };
}

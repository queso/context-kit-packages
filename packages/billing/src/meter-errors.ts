import { and, eq, gt, inArray } from "drizzle-orm";
import type Stripe from "stripe";
import { billingUsageReport } from "./schema/postgres.js";
import type { BillingDb } from "./types.js";
import { sourceIdFromIdempotencyKey } from "./usage.js";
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
 * The usage row a sample error is about. Stripe's docs show the meter event's
 * identifier in `request.identifier`; stripe-node describes that field as the
 * request's idempotency key, and another example in the docs has
 * `request.idempotency_key`. Both of ours carry the source id, so either finds it.
 */
function sampleSourceId(request: unknown): string | null {
  const { identifier, idempotency_key } = (request ?? {}) as { identifier?: unknown; idempotency_key?: unknown };
  const named = [identifier, idempotency_key].find((v): v is string => typeof v === "string" && v !== "");
  return named === undefined ? null : (sourceIdFromIdempotencyKey(named) ?? named);
}

/**
 * Marks the outbox rows an error report names as `failed`, with Stripe's
 * reason. Only rows that were sent to Stripe can change: a row that was never
 * attempted, or is already `late`, `skipped` or `failed`, stays as it is.
 *
 * Clearing the lease means a reporter still waiting for its 200 cannot
 * overwrite the failure with `sent`.
 *
 * Returns a note when some errors match no row. Stripe names only samples of
 * each error, and other systems can send events to the same account.
 */
export async function applyMeterErrors(db: BillingDb, data: MeterErrorData): Promise<string | null> {
  let unmatched = 0;
  const notes: string[] = [];
  for (const type of data.reason.error_types) {
    const messages = new Map<string, string>();
    for (const sample of type.sample_errors) {
      const sourceId = sampleSourceId(sample.request);
      if (sourceId !== null) messages.set(sourceId, sample.error_message);
    }
    const attempted =
      messages.size === 0
        ? []
        : await db
            .select({ sourceId: billingUsageReport.sourceId })
            .from(billingUsageReport)
            .where(and(inArray(billingUsageReport.sourceId, [...messages.keys()]), gt(billingUsageReport.attempts, 0)));
    for (const { sourceId } of attempted) {
      await db
        .update(billingUsageReport)
        .set({
          status: "failed",
          lastError: redact(`${type.code}: ${messages.get(sourceId)}`),
          leaseId: null,
          leaseExpiresAt: null,
        })
        .where(
          and(
            eq(billingUsageReport.sourceId, sourceId),
            inArray(billingUsageReport.status, ["pending", "sent", "needs_review"])
          )
        );
    }
    const missing = type.error_count - attempted.length;
    if (missing > 0) {
      unmatched += missing;
      notes.push(`${type.code}: ${missing}`);
    }
  }
  if (unmatched === 0) return null;
  return `${unmatched} of ${data.reason.error_count} meter errors match no usage row (${notes.join(", ")})`;
}

import type { BillingContext } from "./types.js";

/** What an error passed to `onError` is about. */
export type BillingErrorContext =
  /** A webhook event that was not processed, or that needs a person. */
  | { source: "webhook"; eventId: string; eventType: string }
  /** A usage row that could not be sent, or that will not be billed. */
  | { source: "usage"; sourceId: string; subjectId: string };

/**
 * Tells the app's `onError` about a failure. The hook is not waited for, and
 * nothing it throws or rejects with reaches the caller.
 */
export function notify(ctx: Pick<BillingContext, "onError">, error: unknown, context: BillingErrorContext): void {
  try {
    void Promise.resolve(ctx.onError?.(error, context)).catch(() => {});
  } catch {
    // A logger that fails must not change what billing does.
  }
}

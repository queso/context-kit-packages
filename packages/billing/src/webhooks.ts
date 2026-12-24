import { eq, sql } from "drizzle-orm";
import type Stripe from "stripe";
import { recordSessionCustomer } from "./checkout.js";
import { applyMeterErrors, isMeterErrorNotification } from "./meter-errors.js";
import { billingWebhookEvent } from "./schema/postgres.js";
import { redact } from "./redact.js";
import { syncSubscription, type SyncResult } from "./subscriptions.js";
import type { BillingContext } from "./types.js";

export interface WebhookHandlerOptions {
  /** Signing secret (`whsec_...`) of the destination that sends snapshot events. */
  secret: string;
  /**
   * Signing secret of the destination that sends the two meter error events,
   * which Stripe has only as thin events. Without it they are refused.
   */
  meterErrorSecret?: string;
  /** Signature timestamp tolerance in seconds. Defaults to stripe-node's 300. Never 0, which disables the check. */
  tolerance?: number;
}

export type EventOutcome = "processed" | "duplicate" | "ignored" | "unknown_subject" | "subject_mismatch";

const SUBSCRIPTION_EVENTS = new Set([
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "customer.subscription.paused",
  "customer.subscription.resumed",
  "customer.subscription.trial_will_end",
]);
const CHECKOUT_EVENTS = new Set([
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
]);
const INVOICE_EVENTS = new Set([
  "invoice.paid",
  "invoice.payment_failed",
  "invoice.payment_action_required",
  "invoice.finalized",
]);

const idOf = (v: string | { id: string } | null | undefined): string | null =>
  v == null ? null : typeof v === "string" ? v : v.id;

function isResourceMissing(err: unknown): boolean {
  const e = err as { statusCode?: number; code?: string };
  return e.statusCode === 404 && e.code === "resource_missing";
}

function objectId(event: Stripe.Event): string | null {
  const obj = event.data.object as { id?: unknown };
  return typeof obj.id === "string" ? obj.id : null;
}

/**
 * Handles one verified event. Never applies the payload: it only learns which
 * object changed and re-fetches it, so delivery order does not matter and a
 * second run writes the same rows.
 */
async function handleEvent(ctx: BillingContext, event: Stripe.Event): Promise<SyncResult | null> {
  if (SUBSCRIPTION_EVENTS.has(event.type)) {
    const id = objectId(event);
    return id ? syncSubscription(ctx, id) : null;
  }

  if (CHECKOUT_EVENTS.has(event.type)) {
    const session = event.data.object as Stripe.Checkout.Session;
    if (session.mode !== "subscription") return null;
    const subscriptionId = idOf(session.subscription);
    if (session.client_reference_id) {
      // The app passed its subject as client_reference_id. Normally the
      // customer row already exists (ensureCustomer runs before checkout);
      // this covers a customer Checkout created itself.
      await recordSessionCustomer(ctx.db, session, session.client_reference_id);
    }
    return subscriptionId ? syncSubscription(ctx, subscriptionId) : null;
  }

  if (INVOICE_EVENTS.has(event.type)) {
    // In the pinned API version (2026-12-16.endive, stripe-node 23.4.0) Invoice
    // has no flat `subscription` field. The subscription is at
    // `parent.subscription_details.subscription` (stripe-node type
    // `Invoice.Parent.SubscriptionDetails`), so there is no fallback to add.
    const invoice = event.data.object as Stripe.Invoice;
    const subscriptionId = idOf(invoice.parent?.subscription_details?.subscription);
    return subscriptionId ? syncSubscription(ctx, subscriptionId) : null;
  }

  return null;
}

/**
 * Stores a delivered event id. Returns true when the event was processed before.
 *
 * One statement records the delivery and reads processed_at. The no-op update
 * on conflict makes Postgres return the existing row either way.
 *
 * Two concurrent deliveries of one event can both see processed_at as null and
 * both be handled. That is accepted: a failed event must stay retryable
 * (processed_at stays null), and the handlers are idempotent. syncSubscription
 * runs under an advisory lock and rewrites the same rows, and applyMeterErrors
 * sets the same status and reason.
 */
async function recordDelivery(
  ctx: BillingContext,
  event: { id: string; type: string; objectId: string | null }
): Promise<boolean> {
  const [stored] = await ctx.db
    .insert(billingWebhookEvent)
    .values({ stripeEventId: event.id, type: event.type, objectId: event.objectId })
    .onConflictDoUpdate({ target: billingWebhookEvent.stripeEventId, set: { type: sql`excluded.type` } })
    .returning({ processedAt: billingWebhookEvent.processedAt });
  return stored?.processedAt != null;
}

async function markProcessed(ctx: BillingContext, eventId: string, note: string | null): Promise<void> {
  await ctx.db
    .update(billingWebhookEvent)
    .set({ processedAt: ctx.now?.() ?? new Date(), lastError: note })
    .where(eq(billingWebhookEvent.stripeEventId, eventId));
}

/** Leaves the event unprocessed, so Stripe's retry runs it again. */
async function recordFailure(ctx: BillingContext, eventId: string, err: unknown): Promise<void> {
  const message = redact(err instanceof Error ? err.message : String(err));
  await ctx.db
    .update(billingWebhookEvent)
    .set({ lastError: message })
    .where(eq(billingWebhookEvent.stripeEventId, eventId));
}

/**
 * Records and processes a verified event exactly once. Exposed for apps that
 * verify signatures themselves; most apps use `createWebhookHandler`.
 */
export async function processEvent(ctx: BillingContext, event: Stripe.Event): Promise<EventOutcome> {
  if (await recordDelivery(ctx, { id: event.id, type: event.type, objectId: objectId(event) })) return "duplicate";

  const recognized = SUBSCRIPTION_EVENTS.has(event.type) || CHECKOUT_EVENTS.has(event.type) || INVOICE_EVENTS.has(event.type);
  if (recognized && !objectId(event)) {
    // A retry cannot add the missing id, so mark it processed and record why.
    await markProcessed(ctx, event.id, "missing_object_id");
    return "ignored";
  }

  let result: SyncResult | null;
  try {
    result = await handleEvent(ctx, event);
  } catch (err) {
    if (isResourceMissing(err)) {
      // The object is gone (a deleted test clock takes its customers and
      // subscriptions with it). Retrying cannot succeed, so record and acknowledge.
      await markProcessed(ctx, event.id, "resource_missing");
      return "ignored";
    }
    await recordFailure(ctx, event.id, err);
    throw err;
  }

  if (result?.outcome === "unknown_subject") {
    // Not marked processed: the customer may be mapped moments later (by
    // ensureCustomer or completeCheckout), and Stripe's retry will then succeed.
    // The handler answers 500 so that retry happens.
    await recordFailure(ctx, event.id, "unknown_subject");
    return "unknown_subject";
  }

  const mismatch = result?.outcome === "subject_mismatch";
  await markProcessed(ctx, event.id, mismatch ? "subject_mismatch" : null);

  if (mismatch) return "subject_mismatch";
  return result ? "processed" : "ignored";
}

/**
 * Records and processes a verified thin event exactly once. It acts on the two
 * meter error events: it fetches the full event, since a notification has no
 * details, and marks the usage rows it names as failed. Any other type is
 * stored and ignored.
 */
export async function processEventNotification(
  ctx: BillingContext,
  notification: Stripe.V2.Core.EventNotification
): Promise<EventOutcome> {
  const { id, type } = notification;
  const related = (notification as { related_object?: { id?: string } | null }).related_object?.id ?? null;
  if (await recordDelivery(ctx, { id, type, objectId: related })) return "duplicate";
  if (!isMeterErrorNotification(notification)) {
    await markProcessed(ctx, id, null);
    return "ignored";
  }

  try {
    const event = await notification.fetchEvent();
    await ctx.db.transaction(async (tx) => {
      await markProcessed({ ...ctx, db: tx }, id, await applyMeterErrors(tx, event.data));
    });
    return "processed";
  } catch (err) {
    if ((err as { statusCode?: number }).statusCode === 404) {
      // Stripe keeps events for 30 days. Retrying cannot bring this one back.
      await markProcessed(ctx, id, "resource_missing");
      return "ignored";
    }
    await recordFailure(ctx, id, err);
    throw err;
  }
}

/** Which secret to verify with. The body is not trusted yet; the signature check comes after. */
function isThinEvent(raw: string): boolean {
  try {
    return (JSON.parse(raw) as { object?: unknown } | null)?.object === "v2.core.event";
  } catch {
    return false;
  }
}

/**
 * Builds a Next.js Route Handler for Stripe webhooks:
 *
 * ```ts
 * // app/api/billing/webhook/route.ts
 * export async function POST(request: Request) {
 *   return getBilling().webhookHandler(request);
 * }
 * ```
 *
 * `getBilling` is the app's function that calls `createBilling` on first use, so a
 * build without the Stripe variables does not fail.
 *
 * It reads the raw body with `request.text()`, which signature verification
 * needs, verifies with stripe-node's async verifiers (which work with Node and
 * Web Crypto), and answers 400 for a bad signature, 500 when processing fails
 * (so Stripe retries), and 200 otherwise.
 *
 * It takes both of the package's destinations: snapshot events, and the thin
 * meter error events. Each destination has its own signing secret, and an event
 * is only accepted with the secret of its own kind.
 */
export function createWebhookHandler(
  ctx: BillingContext,
  options: WebhookHandlerOptions
): (request: Request) => Promise<Response> {
  if (!options.secret) throw new Error("createWebhookHandler needs the endpoint's signing secret");
  if (options.tolerance === 0) throw new Error("A tolerance of 0 disables Stripe's timestamp check");

  /** Verifies the request and returns the work to do, or null for a body or signature that is not valid. */
  const verify = async (raw: string, signature: string): Promise<{ livemode: boolean; run: () => Promise<EventOutcome> } | null> => {
    try {
      if (isThinEvent(raw)) {
        const notification = await ctx.stripe.parseEventNotificationAsync(raw, signature, options.meterErrorSecret!, options.tolerance);
        return { livemode: notification.livemode, run: () => processEventNotification(ctx, notification) };
      }
      const event = await ctx.stripe.webhooks.constructEventAsync(raw, signature, options.secret, options.tolerance);
      return { livemode: event.livemode, run: () => processEvent(ctx, event) };
    } catch {
      return null;
    }
  };

  return async (request) => {
    const signature = request.headers.get("stripe-signature");
    if (!signature) return Response.json({ error: "missing signature" }, { status: 400 });

    const raw = await request.text();
    if (!options.meterErrorSecret && isThinEvent(raw)) {
      return Response.json({ error: "thin event received, but meterErrorWebhookSecret is not set" }, { status: 400 });
    }
    const verified = await verify(raw, signature);
    if (!verified) return Response.json({ error: "invalid signature" }, { status: 400 });
    if (ctx.livemode !== undefined && verified.livemode !== ctx.livemode) {
      // With a key of the other mode every lookup is a 404, which would be
      // acknowledged as a deleted object. Refuse, so Stripe retries after the key is fixed.
      return Response.json({ error: "the event and the Stripe key are not of the same mode (sandbox or live)" }, { status: 500 });
    }

    try {
      const outcome = await verified.run();
      if (outcome === "unknown_subject") {
        return Response.json({ error: "subscription's subject is not known yet" }, { status: 500 });
      }
      return Response.json({ received: true, outcome });
    } catch {
      return Response.json({ error: "processing failed" }, { status: 500 });
    }
  };
}

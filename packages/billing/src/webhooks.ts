import { eq, sql } from "drizzle-orm";
import type Stripe from "stripe";
import { recordSessionCustomer } from "./checkout.js";
import { applyMeterErrors, isMeterErrorNotification, namesOwnEvent } from "./meter-errors.js";
import { BillingConfigError, BillingError, SubjectMismatchError, UnknownSubjectError, UsageNotBilledError } from "./errors.js";
import { notify } from "./on-error.js";
import { isOurs } from "./ownership.js";
import { billingWebhookEvent } from "./schema/postgres.js";
import { redact } from "./redact.js";
import { isOtherAppsSubscription, syncSubscription, type SyncResult } from "./subscriptions.js";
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

/** The same answer from Stripe's v2 API, which serves the full thin events and has its own error codes. */
function isEventGone(err: unknown): boolean {
  const e = err as { statusCode?: number; code?: string };
  return e.statusCode === 404 && e.code === "not_found";
}

function objectId(event: Stripe.Event): string | null {
  const obj = event.data.object as { id?: unknown };
  return typeof obj.id === "string" ? obj.id : null;
}

/** Syncs the subscription an event is about, unless the event says it is another app's. */
async function syncFromEvent(ctx: BillingContext, subscriptionId: string, metadata: Stripe.Metadata | null | undefined): Promise<SyncResult> {
  if (await isOtherAppsSubscription(ctx, subscriptionId, metadata)) return { outcome: "other_app", subscriptionId };
  return syncSubscription(ctx, subscriptionId);
}

/**
 * Handles one verified event. Never applies the payload: it only learns which
 * object changed and re-fetches it, so delivery order does not matter and a
 * second run writes the same rows. From the payload's metadata it learns
 * whether the object is this app's at all.
 */
async function handleEvent(ctx: BillingContext, event: Stripe.Event): Promise<SyncResult | null> {
  if (SUBSCRIPTION_EVENTS.has(event.type)) {
    const id = objectId(event);
    return id ? syncFromEvent(ctx, id, (event.data.object as Stripe.Subscription).metadata) : null;
  }

  if (CHECKOUT_EVENTS.has(event.type)) {
    const session = event.data.object as Stripe.Checkout.Session;
    if (session.mode !== "subscription" || !isOurs(ctx.config, session.metadata)) return null;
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
    const details = invoice.parent?.subscription_details;
    const subscriptionId = idOf(details?.subscription);
    return subscriptionId ? syncFromEvent(ctx, subscriptionId, details?.metadata) : null;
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
 * ends with the same rows however often it runs, and applyMeterErrors sets the
 * same status and reason.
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

async function markProcessed(ctx: BillingContext, eventId: string, outcome: "processed" | "ignored" | "subject_mismatch", note: string | null): Promise<void> {
  await ctx.db
    .update(billingWebhookEvent)
    .set({ processedAt: ctx.now?.() ?? new Date(), outcome, lastError: note })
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

  const about = { source: "webhook", eventId: event.id, eventType: event.type } as const;
  const recognized = SUBSCRIPTION_EVENTS.has(event.type) || CHECKOUT_EVENTS.has(event.type) || INVOICE_EVENTS.has(event.type);
  if (recognized && !objectId(event)) {
    // A retry cannot add the missing id, so mark it processed and record why.
    await markProcessed(ctx, event.id, "ignored", "missing_object_id");
    notify(ctx, new BillingError("the event does not name its object"), about);
    return "ignored";
  }

  let result: SyncResult | null;
  try {
    result = await handleEvent(ctx, event);
  } catch (err) {
    if (isResourceMissing(err)) {
      // The object is gone (a deleted test clock takes its customers and
      // subscriptions with it). Retrying cannot succeed, so record and acknowledge.
      await markProcessed(ctx, event.id, "ignored", "resource_missing");
      notify(ctx, err, about);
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
  // Another app's object is not an error, so it leaves no note.
  const outcome = mismatch ? "subject_mismatch" : result?.outcome === "synced" ? "processed" : "ignored";
  await markProcessed(ctx, event.id, outcome, mismatch ? "subject_mismatch" : null);
  return outcome;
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
    await markProcessed(ctx, id, "ignored", null);
    return "ignored";
  }

  const about = { source: "webhook", eventId: id, eventType: type } as const;
  try {
    const event = await notification.fetchEvent().catch((err: unknown) => {
      if (isEventGone(err)) return err as Error;
      throw err;
    });
    if (event instanceof Error) {
      // Stripe keeps events for 30 days. Retrying cannot bring this one back.
      await markProcessed(ctx, id, "ignored", "resource_missing");
      notify(ctx, event, about);
      return "ignored";
    }
    // Another app's meter is no concern of this app. Checked first, because its
    // errors beyond the samples would count as this app's.
    if (related && !namesOwnEvent(ctx.config.app, event.data)) {
      // A meter Stripe does not have says nothing about whose errors these are, so they are counted.
      const meter = await ctx.stripe.billing.meters.retrieve(related).catch((err: unknown) => {
        if (isResourceMissing(err)) return null;
        throw err;
      });
      if (meter && meter.event_name !== ctx.config.overage.meterEventName) {
        await markProcessed(ctx, id, "ignored", null);
        return "ignored";
      }
    }
    const { ours, note, failed } = await ctx.db.transaction(async (tx) => {
      const applied = await applyMeterErrors(tx, ctx.config.app, event.data);
      await markProcessed({ ...ctx, db: tx }, id, applied.ours ? "processed" : "ignored", applied.note);
      return applied;
    });
    for (const { sourceId, subjectId, reason } of failed) {
      notify(ctx, new UsageNotBilledError("failed", reason), { source: "usage", sourceId, subjectId });
    }
    if (note) notify(ctx, new UsageNotBilledError("failed", note), about);
    return ours ? "processed" : "ignored";
  } catch (err) {
    await recordFailure(ctx, id, err);
    throw err;
  }
}

interface VerifiedEvent {
  id: string;
  type: string;
  livemode: boolean;
  /** The subscription it is about, for the error passed to `onError`. */
  subscriptionId: string | null;
  run: () => Promise<EventOutcome>;
}

function subscriptionOf(event: Stripe.Event): string | null {
  const object = event.data.object as { subscription?: string | { id: string } | null; parent?: Stripe.Invoice.Parent | null };
  return SUBSCRIPTION_EVENTS.has(event.type) ? objectId(event) : idOf(object.subscription ?? object.parent?.subscription_details?.subscription);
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
  if (!options.secret) throw new BillingConfigError("createWebhookHandler needs the endpoint's signing secret");
  if (options.tolerance === 0) throw new BillingConfigError("A tolerance of 0 disables Stripe's timestamp check");

  /** Verifies the request and returns the work to do, or null for a body or signature that is not valid. */
  const verify = async (raw: string, signature: string): Promise<VerifiedEvent | null> => {
    try {
      if (isThinEvent(raw)) {
        const notification = await ctx.stripe.parseEventNotificationAsync(raw, signature, options.meterErrorSecret!, options.tolerance);
        return { id: notification.id, type: notification.type, livemode: notification.livemode, subscriptionId: null, run: () => processEventNotification(ctx, notification) };
      }
      const event = await ctx.stripe.webhooks.constructEventAsync(raw, signature, options.secret, options.tolerance);
      return { id: event.id, type: event.type, livemode: event.livemode, subscriptionId: subscriptionOf(event), run: () => processEvent(ctx, event) };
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
    const failed = (error: unknown) => notify(ctx, error, { source: "webhook", eventId: verified.id, eventType: verified.type });
    if (ctx.livemode !== undefined && verified.livemode !== ctx.livemode) {
      // With a key of the other mode every lookup is a 404, which would be
      // acknowledged as a deleted object. Refuse, so Stripe retries after the key is fixed.
      const message = "the event and the Stripe key are not of the same mode (sandbox or live)";
      failed(new BillingError(message));
      return Response.json({ error: message }, { status: 500 });
    }

    try {
      const outcome = await verified.run();
      if (outcome === "subject_mismatch") failed(new SubjectMismatchError(verified.subscriptionId ?? ""));
      if (outcome === "unknown_subject") {
        failed(new UnknownSubjectError(verified.subscriptionId ?? ""));
        return Response.json({ error: "subscription's subject is not known yet" }, { status: 500 });
      }
      return Response.json({ received: true, outcome });
    } catch (error) {
      failed(error);
      return Response.json({ error: "processing failed" }, { status: 500 });
    }
  };
}

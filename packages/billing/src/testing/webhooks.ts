import Stripe from "stripe";
import eventFixture from "./fixtures/event.json";
import { STRIPE_API_VERSION } from "../stripe-client.js";

let counter = 0;

/**
 * A snapshot event as Stripe sends it. `object` is what the event is about, for
 * example `fake.subscriptions.get("sub_1")`. The package reads its id and
 * metadata, then fetches the object from Stripe.
 */
export function stripeEvent(type: string, object: Record<string, unknown>, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...structuredClone(eventFixture),
    id: `evt_fake${(++counter).toString().padStart(6, "0")}`,
    type,
    api_version: STRIPE_API_VERSION,
    livemode: false,
    data: { object },
    ...overrides,
  };
}

/** The POST Stripe would send for an event, signed with `secret`. Pass it to your webhook route's `POST`. */
export async function signedWebhookRequest(
  event: object,
  options: { secret: string; url?: string; /** Unix seconds. Default: now. */ timestamp?: number }
): Promise<Request> {
  const body = JSON.stringify(event);
  // The async signer works with Node's and with Web Crypto.
  const signature = await Stripe.webhooks.generateTestHeaderStringAsync({
    payload: body,
    secret: options.secret,
    ...(options.timestamp === undefined ? {} : { timestamp: options.timestamp }),
  });
  return new Request(options.url ?? "http://localhost/api/billing/webhook", {
    method: "POST",
    headers: { "stripe-signature": signature, "content-type": "application/json" },
    body,
  });
}

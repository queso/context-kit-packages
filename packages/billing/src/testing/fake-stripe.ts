import Stripe from "stripe";
import { APP_KEY } from "../ownership.js";
import { createStripeClient } from "../stripe-client.js";
import { BillingError } from "../errors.js";
import type { BillingConfig } from "../types.js";
import customerFixture from "./fixtures/customer.json";
import subscriptionFixture from "./fixtures/subscription.json";
import priceFixture from "./fixtures/price.json";
import productFixture from "./fixtures/product.json";
import invoiceFixture from "./fixtures/invoice.json";
import invoiceItemFixture from "./fixtures/invoiceitem.json";
import checkoutSessionFixture from "./fixtures/checkout.session.json";
import portalConfigurationFixture from "./fixtures/billing_portal.configuration.json";
import portalSessionFixture from "./fixtures/billing_portal.session.json";
import meterFixture from "./fixtures/billing.meter.json";
import meterEventFixture from "./fixtures/billing.meter_event.json";


type Json = Record<string, unknown>;

export interface RecordedRequest {
  method: string;
  path: string;
  params: Json;
  idempotencyKey: string | null;
}

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

/** Keys that would reach an object's prototype instead of the object. */
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** Parses Stripe's `a[b][0][c]=x` form encoding into nested objects and arrays. */
export function parseStripeForm(body: string): Json {
  const out: Json = {};
  for (const [rawKey, value] of new URLSearchParams(body)) {
    const parts = rawKey.split(/\[|\]\[|\]/).filter((p) => p !== "");
    if (parts.some((part) => UNSAFE_KEYS.has(part))) throw new BillingError(`fake stripe: refused form key ${rawKey}`);
    let node: Record<string, unknown> | unknown[] = out;
    parts.forEach((part, i) => {
      const last = i === parts.length - 1;
      const nextIsIndex = !last && /^\d+$/.test(parts[i + 1]!);
      const key: string | number = Array.isArray(node) ? Number(part) : part;
      const container = node as Record<string | number, unknown>;
      if (last) {
        container[key] = value;
      } else {
        if (container[key] === undefined) container[key] = nextIsIndex ? [] : {};
        node = container[key] as Record<string, unknown> | unknown[];
      }
    });
  }
  return out;
}

export interface SubscriptionSpec {
  id: string;
  customer: string;
  status: Stripe.Subscription.Status;
  priceIds: string[];
  /** The app its metadata names. Default: the fake's `app`. Null leaves it out, as for a subscription made by hand. */
  app?: string | null;
  periodStart?: number;
  periodEnd?: number;
  metadata?: Record<string, string>;
  /** Quantity of the licensed items. Default 1. */
  quantity?: number;
  cancelAt?: number | null;
  /** Stripe's `cancel_at_period_end`. Set `cancelAt` as well for what Stripe documents for classic billing mode. */
  cancelAtPeriodEnd?: boolean;
  trialEnd?: number | null;
  /** Finalization time of the latest invoice, for past_due subscriptions. Also stored as an open invoice. */
  latestInvoiceFinalizedAt?: number | null;
  /** Finalization times of every open (unpaid) invoice of the subscription, oldest first or not. */
  openInvoicesFinalizedAt?: number[];
  /** paid_at of invoices the subscription has paid. */
  paidInvoicesPaidAt?: number[];
  /** Why the latest invoice was made. Default "subscription_cycle", as for every other invoice. */
  latestInvoiceReason?: string;
  /** When it was paused. */
  pausedAt?: number;
  /** When the subscription started. Default: the period start. */
  startDate?: number;
  /** When the subscription ended. */
  endedAt?: number | null;
  /** Status of the latest invoice. Default "open". */
  latestInvoiceStatus?: "draft" | "open" | "paid";
  livemode?: boolean;
}

let counter = 0;
const nextId = (prefix: string) => `${prefix}_fake${(++counter).toString().padStart(6, "0")}`;

/**
 * An in-memory stand-in for the Stripe API, reached through stripe-node's own
 * fetch HTTP client so the real SDK builds every request. Objects start from
 * Stripe's published fixtures (see fixtures/SOURCE.md) with only the
 * fields a test needs overridden.
 *
 * It keeps state, unlike stripe-mock, so a test can create a customer, put a
 * subscription on it and read it back. It answers the requests this package
 * makes, and 404 "no route" to any other. It shows how your app behaves, not how
 * Stripe does: request shapes are checked against Stripe's OpenAPI spec
 * separately, in the package's own stripe-mock.test.ts.
 */
export class FakeStripe {
  readonly requests: RecordedRequest[] = [];
  readonly customers = new Map<string, Json>();
  readonly subscriptions = new Map<string, Json>();
  readonly prices = new Map<string, Json>();
  readonly products = new Map<string, Json>();
  readonly meters = new Map<string, Json>();
  readonly meterEvents: Json[] = [];
  readonly checkoutSessions = new Map<string, Json>();
  readonly invoices = new Map<string, Json>();
  readonly portalConfigurations = new Map<string, Json>();
  /** Proration invoice items waiting for the next invoice, by subscription id. */
  readonly pendingProrations = new Map<string, Json[]>();
  /** Invoice items, newest first as Stripe lists them. An items update adds its prorations. */
  readonly invoiceItems: Json[] = [];
  /** Full v2 events, served at GET /v2/core/events/{id}. */
  readonly v2Events = new Map<string, Json>();
  /** Runs after a request is handled and before its response is returned. */
  afterHandling: ((r: RecordedRequest) => Promise<void>) | undefined;
  /** How many lines a preview invoice embeds; the rest are only on its lines URL. */
  previewLinesEmbedded = 10;
  /** Written to the metadata of what `put*` and `addCatalog` make, as the package does. Use your config's `app`. */
  readonly app: string;
  private readonly previewLines = new Map<string, Json[]>();
  /** Stripe's clock, in unix seconds. Prorations are computed at this time. Set it when your periods are fixed dates. */
  now = Math.floor(Date.now() / 1000);
  private readonly idempotent = new Map<string, { status: number; body: Json }>();
  private readonly failures: {
    match: (r: RecordedRequest) => boolean;
    status: number;
    body: Json;
    times: number;
    afterHandling: boolean;
    /** Save the failure as the idempotency key's response, as Stripe does for 500s. */
    cache: boolean;
    /** The client sees a dropped connection (no HTTP status) instead of a response. */
    network?: boolean;
  }[] = [];

  constructor(options: { app?: string } = {}) {
    this.app = options.app ?? "test";
  }

  private tagged(metadata: Record<string, string> = {}, app: string | null = this.app): Record<string, string> {
    return app === null || APP_KEY in metadata ? metadata : { ...metadata, [APP_KEY]: app };
  }

  /**
   * Adds what `bootstrapCatalog` would have made for a config: the meter, a price
   * for each paid plan, the overage price and the portal configuration. Returns
   * the price id of each paid plan by its key, plus `overage`. Amounts are in cents.
   */
  addCatalog<Plan extends string>(config: BillingConfig<Plan>, unitAmounts: Partial<Record<Plan | "overage", number>> = {}): Record<Plan | "overage", string> {
    const metadata = { [APP_KEY]: config.app };
    this.meters.set("mtr_fake", { ...(clone(meterFixture) as Json), id: "mtr_fake", event_name: config.overage.meterEventName, status: "active" });
    this.putPortalConfiguration(nextId("bpc"), metadata);
    const prices = {} as Record<Plan | "overage", string>;
    for (const plan of Object.keys(config.plans) as Plan[]) {
      const { priceLookupKey } = config.plans[plan];
      if (!priceLookupKey) continue;
      const price = this.addPrice({ lookupKey: priceLookupKey, metadata: { ...metadata, plan_key: plan }, unitAmount: unitAmounts[plan] });
      prices[plan] = String(price.id);
    }
    const overage = this.addPrice({ lookupKey: config.overage.priceLookupKey, usageType: "metered", metadata, unitAmount: unitAmounts.overage ?? 10 });
    prices.overage = String(overage.id);
    return prices;
  }

  /**
   * How a repeated meter event identifier is refused.
   * - "v1-message": what Stripe test mode was observed to return on v1, an
   *   invalid_request_error with no code and the message "An event already
   *   exists with identifier <id>." (reported in dlopez2392/bis-platform#146).
   * - "v2-code": the documented v2 error, code duplicate_meter_event.
   */
  duplicateStyle: "v1-message" | "v2-code" = "v1-message";

  private duplicateMeterEventError(identifier: string): Json {
    return this.duplicateStyle === "v2-code"
      ? { error: { type: "invalid_request_error", code: "duplicate_meter_event", message: "A meter event with a duplicate identifier has already been submitted." } }
      : { error: { type: "invalid_request_error", message: `An event already exists with identifier ${identifier}.` } };
  }

  /** The stripe-node client wired to this fake. */
  client(): Stripe {
    return createStripeClient("sk_test_fake", {
      httpClient: Stripe.createFetchHttpClient(this.fetch as typeof fetch),
      maxNetworkRetries: 0,
    });
  }

  /** Make the next `times` requests matching `match` fail with `status`. */
  failNext(
    match: (r: RecordedRequest) => boolean,
    status = 500,
    times = 1,
    body: Json = { error: { type: "api_error", message: "fake failure" } }
  ): void {
    this.failures.push({ match, status, body, times, afterHandling: false, cache: false });
  }

  /**
   * Like failNext for one request, but the failure is saved as the response for
   * the request's idempotency key, so a later POST with the same key replays it.
   * Stripe does this for every first result, 500 errors included.
   */
  failAndCache(
    match: (r: RecordedRequest) => boolean,
    status = 500,
    body: Json = { error: { type: "api_error", message: "fake failure" } }
  ): void {
    this.failures.push({ match, status, body, times: 1, afterHandling: false, cache: true });
  }

  /**
   * The next matching request ends in a dropped connection: stripe-node raises a
   * connection error with no statusCode. With `afterHandling`, Stripe processed
   * the request first (a timeout after the work was done).
   */
  failNetwork(match: (r: RecordedRequest) => boolean, afterHandling = false): void {
    this.failures.push({ match, status: 0, body: {}, times: 1, afterHandling, cache: false, network: true });
  }

  /**
   * Stripe handles the next matching request, then the response is lost (the
   * client sees `status`). Models a crash or timeout after Stripe accepted it.
   */
  loseNextResponse(match: (r: RecordedRequest) => boolean, status = 500): void {
    this.failures.push({
      match,
      status,
      body: { error: { type: "api_error", message: "response lost" } },
      times: 1,
      afterHandling: true,
      cache: false,
    });
  }

  addPrice(spec: {
    id?: string;
    lookupKey: string | null;
    usageType?: "licensed" | "metered";
    unitAmount?: number | undefined;
    metadata?: Record<string, string>;
    product?: string;
  }): Json {
    const id = spec.id ?? nextId("price");
    const price = clone(priceFixture) as Json;
    Object.assign(price, {
      id,
      lookup_key: spec.lookupKey,
      metadata: spec.metadata ?? {},
      product: spec.product ?? "prod_fake",
      unit_amount: spec.unitAmount ?? 2900,
      unit_amount_decimal: String(spec.unitAmount ?? 2900),
      recurring: {
        interval: "month",
        interval_count: 1,
        meter: spec.usageType === "metered" ? "mtr_fake" : null,
        usage_type: spec.usageType ?? "licensed",
        trial_period_days: null,
      },
    });
    this.prices.set(id, price);
    return price;
  }

  putSubscription(spec: SubscriptionSpec): Json {
    const sub = clone(subscriptionFixture) as Json;
    const metadata = this.tagged(spec.metadata, spec.app);
    const periodStart = spec.periodStart ?? 1_767_225_600; // 2026-01-01T00:00:00Z
    const periodEnd = spec.periodEnd ?? 1_769_904_000; // 2026-02-01T00:00:00Z
    const items = spec.priceIds.map((priceId, i) => {
      const price = this.prices.get(priceId);
      if (!price) throw new BillingError(`fake stripe: unknown price ${priceId}`);
      const base = clone((subscriptionFixture as Json & { items: { data: Json[] } }).items.data[0]!);
      return {
        ...base,
        id: `si_${spec.id}_${i}`,
        subscription: spec.id,
        price: clone(price),
        quantity: (price.recurring as Json).usage_type === "metered" ? undefined : (spec.quantity ?? 1),
        current_period_start: periodStart,
        current_period_end: periodEnd,
      };
    });
    const invoice = (id: string, status: string, finalizedAt: number | null): Json => {
      const inv = clone(invoiceFixture) as Json;
      Object.assign(inv, {
        id,
        customer: spec.customer,
        status,
        billing_reason: "subscription_cycle",
        ...(finalizedAt === null ? {} : { created: finalizedAt }),
        status_transitions: { finalized_at: finalizedAt, marked_uncollectible_at: null, paid_at: null, voided_at: null },
        parent: {
          type: "subscription_details",
          quote_details: null,
          subscription_details: { metadata, subscription: spec.id },
        },
      });
      return inv;
    };
    for (const [id, inv] of this.invoices) {
      if (((inv.parent as Json)?.subscription_details as Json)?.subscription === spec.id) this.invoices.delete(id);
    }
    (spec.paidInvoicesPaidAt ?? []).forEach((t, i) => {
      const inv = invoice(`in_${spec.id}_paid${i}`, "paid", t - 3600);
      Object.assign(inv, { created: t - 3600 });
      (inv.status_transitions as Json).paid_at = t;
      this.invoices.set(String(inv.id), inv);
    });
    (spec.openInvoicesFinalizedAt ?? []).forEach((t, i) => {
      const inv = invoice(`in_${spec.id}_open${i}`, "open", t);
      Object.assign(inv, { created: t });
      this.invoices.set(String(inv.id), inv);
    });
    let latestInvoice: Json | null = null;
    if (spec.latestInvoiceFinalizedAt !== undefined && spec.latestInvoiceFinalizedAt !== null) {
      const status = spec.latestInvoiceStatus ?? "open";
      latestInvoice = invoice(`in_${spec.id}`, status, status === "draft" ? null : spec.latestInvoiceFinalizedAt);
      Object.assign(latestInvoice, { created: spec.latestInvoiceFinalizedAt, billing_reason: spec.latestInvoiceReason ?? "subscription_cycle" });
      this.invoices.set(String(latestInvoice.id), latestInvoice);
    }
    Object.assign(sub, {
      id: spec.id,
      customer: spec.customer,
      status: spec.status,
      metadata,
      cancel_at: spec.cancelAt ?? null,
      cancel_at_period_end: spec.cancelAtPeriodEnd ?? false,
      trial_end: spec.trialEnd ?? null,
      start_date: spec.startDate ?? periodStart,
      ended_at: spec.endedAt ?? null,
      ...(spec.pausedAt ? { status_details: { paused: { transitioned_at: spec.pausedAt, type: "subscription" } } } : {}),
      livemode: spec.livemode ?? false,
      billing_mode: { type: "flexible", flexible: { proration_discounts: "included" } },
      items: { object: "list", data: items, has_more: false, url: `/v1/subscription_items?subscription=${spec.id}` },
      latest_invoice: latestInvoice,
    });
    this.subscriptions.set(spec.id, sub);
    return sub;
  }

  /** Simulate the customer finishing Checkout: the session completes with a subscription. */
  completeCheckoutSession(sessionId: string, subscriptionId: string): void {
    const cs = this.checkoutSessions.get(sessionId);
    if (!cs) throw new BillingError(`fake stripe: unknown checkout session ${sessionId}`);
    Object.assign(cs, { status: "complete", payment_status: "paid", subscription: subscriptionId });
  }

  putPortalConfiguration(id: string, metadata: Record<string, string>, overrides: Json = {}): Json {
    const configuration = clone(portalConfigurationFixture) as Json;
    Object.assign(configuration, { id, metadata, is_default: false, active: true, ...overrides });
    this.portalConfigurations.set(id, configuration);
    return configuration;
  }

  /**
   * Whether a list filtered by this customer is refused: it was deleted, or
   * nothing ever named it. One that a `put*` object names counts as existing, so
   * a test need not put the customer as well.
   */
  private isUnknownCustomer(id: unknown): boolean {
    if (id === undefined) return false;
    const customer = this.customers.get(String(id));
    if (customer) return customer.deleted === true;
    return ![this.subscriptions, this.checkoutSessions, this.invoices].some((objects) => [...objects.values()].some((o) => o.customer === id));
  }

  /** A deleted customer can still be retrieved, as a stub, but not used in a list filter. */
  deleteCustomer(id: string): void {
    this.customers.set(id, { id, object: "customer", deleted: true });
  }

  putCustomer(id: string, metadata: Record<string, string> = {}, options: { app?: string | null } = {}): Json {
    return this.storeCustomer(id, this.tagged(metadata, options.app));
  }

  private storeCustomer(id: string, metadata: Record<string, string>): Json {
    const customer = clone(customerFixture) as Json;
    Object.assign(customer, { id, metadata, livemode: false, created: Math.floor(Date.now() / 1000) });
    this.customers.set(id, customer);
    return customer;
  }

  /**
   * What an items update does to a subscription, as Stripe does it: an entry with
   * an `id` changes that item, one without adds an item, and items not named stay.
   * Returns the new items and the prorations, or an error for an unknown id or price.
   */
  private applyItems(sub: Json, updates: Json[], prorate: boolean): { items: Json[]; prorations: Json[] } | [number, Json] {
    const items = clone((sub.items as { data: Json[] }).data);
    const prorations: Json[] = [];
    for (const update of updates) {
      const price = this.prices.get(String(update.price));
      if (!price) return notFound("price", String(update.price));
      if (!update.id) {
        items.push({ ...clone(items[0]!), id: nextId("si"), price: clone(price) });
        continue;
      }
      const item = items.find((i) => i.id === update.id);
      if (!item) return notFound("subscription_item", String(update.id));
      const old = item.price as Json;
      if (old.id === price.id) continue;
      const [start, end] = [Number(item.current_period_start), Number(item.current_period_end)];
      const left = (end - this.now) / (end - start);
      // Stripe: "When changing a subscription item's price, quantity is set to 1 unless a quantity parameter is provided."
      const oldQuantity = Number(item.quantity ?? 1);
      const quantity = Number(update.quantity ?? 1);
      if (prorate && sub.status !== "trialing") {
        for (const [amount, text] of [
          [-Math.round(Number(old.unit_amount) * oldQuantity * left), "Unused time"],
          [Math.round(Number(price.unit_amount) * quantity * left), "Remaining time"],
        ] as const) {
          prorations.push({
            object: "line_item",
            id: nextId("il"),
            amount,
            currency: "usd",
            description: text,
            period: { start: this.now, end },
            pricing: { type: "price_details", price_details: { price: amount < 0 ? old.id : price.id, product: "prod_fake" } },
          });
        }
      }
      item.price = clone(price);
      item.quantity = quantity;
    }
    return { items, prorations };
  }

  readonly fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    const bodyText = typeof init?.body === "string" ? init.body : "";
    const params = method === "GET" || method === "DELETE" ? parseStripeForm(url.search.slice(1)) : parseStripeForm(bodyText);
    const req: RecordedRequest = {
      method,
      path: url.pathname,
      params,
      idempotencyKey: headers.get("idempotency-key"),
    };
    this.requests.push(req);

    // Stripe replays the saved response for a repeated idempotency key. This
    // comes first: an injected failure never overrides a replay, and is left
    // armed for the next request that actually reaches handling.
    const idemKey = req.idempotencyKey ? `${method} ${url.pathname} ${req.idempotencyKey}` : null;
    if (idemKey && method === "POST") {
      const saved = this.idempotent.get(idemKey);
      if (saved) return json(saved.status, saved.body);
    }

    const failure = this.failures.find((f) => f.times > 0 && f.match(req));
    if (failure) failure.times--;
    if (failure?.network && !failure.afterHandling) throw new TypeError("fake network error");
    if (failure && !failure.afterHandling) {
      if (failure.cache && idemKey && method === "POST") {
        this.idempotent.set(idemKey, { status: failure.status, body: failure.body });
      }
      return json(failure.status, failure.body);
    }
    const [status, body] = this.route(req);
    if (idemKey && method === "POST") this.idempotent.set(idemKey, { status, body });
    if (this.afterHandling) await this.afterHandling(req);
    if (failure?.afterHandling) {
      if (failure.network) throw new TypeError("fake network error");
      return json(failure.status, failure.body);
    }
    return json(status, body);
  };

  private route(req: RecordedRequest): [number, Json] {
    const { method, path, params } = req;
    let m: RegExpMatchArray | null;

    if (method === "GET" && (m = path.match(/^\/v2\/core\/events\/([^/]+)$/))) {
      const event = this.v2Events.get(m[1]!);
      return event ? [200, event] : [404, { error: { code: "not_found", message: `Event ${m[1]} not found.` } }];
    }
    if (method === "POST" && path === "/v1/customers") {
      const id = nextId("cus");
      return [200, this.storeCustomer(id, (params.metadata as Record<string, string>) ?? {})];
    }
    if (method === "GET" && path !== "/v1/customers/search" && (m = path.match(/^\/v1\/customers\/([^/]+)$/))) {
      const c = this.customers.get(m[1]!);
      return c ? [200, c] : notFound("customer", m[1]!);
    }
    if (method === "POST" && (m = path.match(/^\/v1\/customers\/([^/]+)$/))) {
      const c = this.customers.get(m[1]!);
      if (!c) return notFound("customer", m[1]!);
      mergeMetadata(c, params.metadata);
      for (const k of ["name", "email"]) if (params[k] !== undefined) c[k] = params[k];
      return [200, c];
    }
    if (method === "GET" && path === "/v1/checkout/sessions") {
      if (this.isUnknownCustomer(params.customer)) return unknownCustomer(params.customer);
      const data = [...this.checkoutSessions.values()].filter(
        (cs) => (!params.customer || cs.customer === params.customer) && (!params.status || cs.status === params.status)
      );
      return [200, paginate(data, params, path)];
    }
    if (method === "POST" && (m = path.match(/^\/v1\/checkout\/sessions\/([^/]+)\/expire$/))) {
      const cs = this.checkoutSessions.get(m[1]!);
      if (!cs) return notFound("checkout.session", m[1]!);
      if (cs.status !== "open") {
        return [400, { error: { type: "invalid_request_error", message: `Only Checkout Sessions with a status of open can be expired.` } }];
      }
      cs.status = "expired";
      return [200, cs];
    }
    if (method === "GET" && path === "/v1/customers") {
      const since = Number((params.created as Json | undefined)?.gte ?? 0);
      return [200, paginate([...this.customers.values()].filter((c) => !c.deleted && Number(c.created) >= since), params, path)];
    }
    if (method === "GET" && (m = path.match(/^\/v1\/checkout\/sessions\/([^/]+)$/))) {
      const cs = this.checkoutSessions.get(m[1]!);
      return cs ? [200, cs] : notFound("checkout.session", m[1]!);
    }
    if (method === "GET" && path === "/v1/customers/search") {
      const query = String(params.query ?? "");
      const clause = /metadata\['([^']+)'\]:'((?:[^'\\]|\\.)*)'/g;
      const wanted = [...query.matchAll(clause)].map((c) => [c[1]!, c[2]!.replace(/\\(.)/g, "$1")] as const);
      if (wanted.length === 0 || query.replace(clause, "x") !== wanted.map(() => "x").join(" AND ")) {
        return [400, { error: { type: "invalid_request_error", message: `fake stripe: unsupported search query ${query}` } }];
      }
      const data = [...this.customers.values()].filter((c) => wanted.every(([key, value]) => (c.metadata as Json | undefined)?.[key] === value));
      // Search pages with opaque `page` tokens (here, the numeric offset).
      const limit = pageLimit(params);
      const start = params.page ? Number(params.page) : 0;
      const page = data.slice(start, start + limit);
      const hasMore = start + page.length < data.length;
      return [
        200,
        { object: "search_result", data: page, has_more: hasMore, next_page: hasMore ? String(start + limit) : null, url: path },
      ];
    }
    if (method === "GET" && (m = path.match(/^\/v1\/subscriptions\/([^/]+)$/))) {
      const s = this.subscriptions.get(m[1]!);
      if (!s) return notFound("subscription", m[1]!);
      const out = clone(s);
      const expand = (params.expand as string[] | undefined) ?? [];
      if (!expand.includes("latest_invoice") && out.latest_invoice) {
        out.latest_invoice = (out.latest_invoice as Json).id;
      }
      const customer = this.customers.get(String(out.customer));
      if (expand.includes("customer") && customer) out.customer = clone(customer);
      return [200, out];
    }
    if (method === "POST" && (m = path.match(/^\/v1\/subscriptions\/([^/]+)$/))) {
      const s = this.subscriptions.get(m[1]!);
      if (!s) return notFound("subscription", m[1]!);
      if (s.status === "canceled") {
        return [400, { error: { type: "invalid_request_error", message: "A canceled subscription can only update its cancellation_details and metadata." } }];
      }
      const applied = this.applyItems(s, (params.items as Json[] | undefined) ?? [], params.proration_behavior !== "none");
      if (Array.isArray(applied)) return applied;
      (s.items as Json).data = applied.items;
      for (const { amount, period, pricing } of applied.prorations) {
        this.invoiceItems.unshift({
          ...(clone(invoiceItemFixture) as Json),
          id: nextId("ii"),
          customer: s.customer,
          date: this.now,
          proration: true,
          parent: { type: "subscription_details", subscription_details: { subscription: s.id } },
          ...{ amount, period, pricing },
        });
      }
      this.pendingProrations.set(m[1]!, [...(this.pendingProrations.get(m[1]!) ?? []), ...applied.prorations]);
      return [200, clone(s)];
    }
    if (method === "POST" && path === "/v1/invoices/create_preview") {
      const s = this.subscriptions.get(String(params.subscription));
      if (!s) return notFound("subscription", String(params.subscription));
      const details = (params.subscription_details as Json | undefined) ?? {};
      const applied = this.applyItems(s, (details.items as Json[] | undefined) ?? [], details.proration_behavior !== "none");
      if (Array.isArray(applied)) return applied;
      // Prorations of this preview are subscription item lines. Prorations left by an
      // earlier update are invoice items already waiting for the next invoice.
      const lines = [
        ...(this.pendingProrations.get(String(s.id)) ?? []).map((l) => ({ ...l, parent: { type: "invoice_item_details", invoice_item_details: { proration: true } } })),
        ...applied.prorations.map((l) => ({ ...l, parent: { type: "subscription_item_details", subscription_item_details: { proration: true } } })),
        ...applied.items.map((i) => {
          const price = i.price as Json;
          const metered = (price.recurring as Json).usage_type === "metered";
          return {
            object: "line_item",
            id: nextId("il"),
            amount: metered ? 0 : Number(price.unit_amount) * Number(i.quantity ?? 1),
            currency: "usd",
            parent: { type: "subscription_item_details", subscription_item_details: { proration: false } },
          };
        }),
      ];
      const invoice = clone(invoiceFixture) as Json;
      const total = lines.reduce((sum, l) => sum + Number((l as Json).amount), 0);
      const id = nextId("upcoming_in");
      const embedded = lines.slice(0, this.previewLinesEmbedded);
      this.previewLines.set(id, lines);
      Object.assign(invoice, {
        id,
        currency: "usd",
        total,
        lines: { object: "list", data: embedded, has_more: embedded.length < lines.length, url: `/v1/invoices/${id}/lines` },
      });
      return [200, invoice];
    }
    if (method === "GET" && (m = path.match(/^\/v1\/invoices\/([^/]+)\/lines$/))) {
      const lines = this.previewLines.get(m[1]!);
      return lines ? [200, paginate(lines, params, path)] : notFound("invoice", m[1]!);
    }
    if (method === "GET" && path === "/v1/subscriptions") {
      if (this.isUnknownCustomer(params.customer)) return unknownCustomer(params.customer);
      const data = [...this.subscriptions.values()]
        .filter((s) => !params.customer || s.customer === params.customer)
        .filter((s) =>
          params.status === "all"
            ? true
            : params.status
              ? s.status === params.status
              : !["canceled", "incomplete_expired"].includes(String(s.status))
        )
        .map((s) => {
          const out = clone(s);
          const expand = (params.expand as string[] | undefined) ?? [];
          if (!expand.includes("data.latest_invoice") && out.latest_invoice) {
            out.latest_invoice = (out.latest_invoice as Json).id;
          }
          return out;
        });
      return [200, paginate(data, params, path)];
    }
    if (method === "GET" && path === "/v1/invoiceitems") {
      if (this.isUnknownCustomer(params.customer)) return unknownCustomer(params.customer);
      const since = Number((params.created as Json | undefined)?.gte ?? 0);
      const expand = ((params.expand as string[] | undefined) ?? []).includes("data.pricing.price_details.price");
      const data = this.invoiceItems
        .filter((i) => (!params.customer || i.customer === params.customer) && Number(i.date) >= since)
        .map((i) => {
          const item = clone(i) as Json & { pricing: { price_details: Json } };
          const details = item.pricing.price_details;
          if (expand) details.price = clone(this.prices.get(String(details.price))!);
          return item;
        });
      return [200, paginate(data, params, path)];
    }
    if (method === "GET" && path === "/v1/invoices") {
      if (this.isUnknownCustomer(params.customer)) return unknownCustomer(params.customer);
      // Stripe lists newest first.
      const data = [...this.invoices.values()]
        .filter(
          (inv) =>
            (!params.customer || inv.customer === params.customer) &&
            (!params.subscription || ((inv.parent as Json)?.subscription_details as Json)?.subscription === params.subscription) &&
            (!params.status || inv.status === params.status)
        )
        .sort((a, b) => Number(b.created) - Number(a.created));
      return [200, paginate(data, params, path)];
    }
    if (method === "GET" && path === "/v1/prices") {
      const keys = (params.lookup_keys as string[] | undefined) ?? [];
      const meter = (params.recurring as Json | undefined)?.meter;
      const expand = ((params.expand as string[] | undefined) ?? []).includes("data.product");
      const data = [...this.prices.values()]
        .filter((p) => keys.length === 0 || keys.includes(String(p.lookup_key)))
        .filter((p) => meter === undefined || (p.recurring as Json | null)?.meter === meter)
        .map((p) => {
          const product = expand && this.products.get(String(p.product));
          return product ? { ...clone(p), product: clone(product) } : p;
        });
      return [200, paginate(data.filter((p) => p.active !== false), params, path)];
    }
    if (method === "POST" && path === "/v1/products") {
      const product = clone(productFixture) as Json;
      Object.assign(product, { id: nextId("prod"), name: params.name, metadata: params.metadata ?? {} });
      this.products.set(String(product.id), product);
      return [200, product];
    }
    if (method === "GET" && (m = path.match(/^\/v1\/prices\/([^/]+)$/))) {
      const price = this.prices.get(m[1]!);
      return price ? [200, price] : notFound("price", m[1]!);
    }
    if (method === "POST" && path === "/v1/prices") {
      const recurring = (params.recurring as Json | undefined) ?? {};
      if (params.transfer_lookup_key === "true") {
        for (const p of this.prices.values()) if (p.lookup_key === params.lookup_key) p.lookup_key = null;
      }
      const price = this.addPrice({
        lookupKey: (params.lookup_key as string) ?? null,
        usageType: recurring.usage_type === "metered" ? "metered" : "licensed",
        unitAmount: Number(params.unit_amount ?? 0),
        metadata: (params.metadata as Record<string, string>) ?? {},
        product: params.product as string,
      });
      if (recurring.meter) (price.recurring as Json).meter = recurring.meter;
      return [200, price];
    }
    if (method === "GET" && path === "/v1/billing/meters") {
      return [200, paginate([...this.meters.values()], params, path)];
    }
    if (method === "GET" && (m = path.match(/^\/v1\/billing\/meters\/([^/]+)$/))) {
      const meter = this.meters.get(m[1]!);
      return meter ? [200, meter] : notFound("billing.meter", m[1]!);
    }
    if (method === "POST" && path === "/v1/billing/meters") {
      const meter = clone(meterFixture) as Json;
      Object.assign(meter, {
        id: nextId("mtr"),
        event_name: params.event_name,
        display_name: params.display_name,
        status: "active",
        default_aggregation: params.default_aggregation ?? { formula: "sum" },
        customer_mapping: params.customer_mapping ?? { type: "by_id", event_payload_key: "stripe_customer_id" },
        value_settings: params.value_settings ?? { event_payload_key: "value" },
        event_time_window: params.event_time_window ?? null,
      });
      this.meters.set(String(meter.id), meter);
      return [200, meter];
    }
    if (method === "POST" && path === "/v1/billing/meter_events") {
      const event = clone(meterEventFixture) as Json;
      Object.assign(event, {
        event_name: params.event_name,
        identifier: params.identifier,
        payload: params.payload,
        timestamp: Number(params.timestamp),
      });
      // A repeated identifier under the same idempotency key never gets here: the
      // saved response is replayed above. Under a new key, Stripe refuses it.
      if (this.meterEvents.some((e) => e.identifier === params.identifier)) {
        return [400, this.duplicateMeterEventError(String(params.identifier))];
      }
      this.meterEvents.push(event);
      return [200, event];
    }
    if (method === "POST" && path === "/v1/checkout/sessions") {
      const session = clone(checkoutSessionFixture) as Json;
      const id = nextId("cs_test");
      Object.assign(session, {
        id,
        url: `https://checkout.stripe.com/c/pay/${id}`,
        mode: params.mode,
        customer: params.customer,
        client_reference_id: params.client_reference_id,
        metadata: params.metadata ?? {},
        subscription: null,
        status: "open",
        created: Math.floor(Date.now() / 1000) + this.checkoutSessions.size,
      });
      this.checkoutSessions.set(id, session);
      return [200, session];
    }
    if (path.startsWith("/v1/billing_portal/configurations")) {
      const id = path.split("/")[4];
      if (method === "GET") {
        const data = [...this.portalConfigurations.values()].filter((c) => params.active === undefined || String(c.active) === params.active);
        return [200, paginate(data, params, path)];
      }
      const configuration = id
        ? this.portalConfigurations.get(id)
        : this.putPortalConfiguration(nextId("bpc"), (params.metadata as Record<string, string>) ?? {});
      if (!configuration) return notFound("configuration", id!);
      const { metadata, ...changes } = params;
      mergeForm(configuration, changes);
      mergeMetadata(configuration, metadata);
      return [200, configuration];
    }
    if (method === "POST" && path === "/v1/billing_portal/sessions") {
      const session = clone(portalSessionFixture) as Json;
      Object.assign(session, {
        id: nextId("bps"),
        customer: params.customer,
        return_url: params.return_url,
        url: `https://billing.stripe.com/p/session/${nextId("test")}`,
      });
      return [200, session];
    }
    return [404, { error: { type: "invalid_request_error", message: `fake stripe: no route for ${method} ${path}` } }];
  }
}

/** Applies form parameters to an object field by field, turning "true" and "false" into booleans. */
function mergeForm(target: Json, changes: Json): void {
  for (const [key, value] of Object.entries(changes)) {
    if (typeof value === "object" && value !== null && !Array.isArray(value)) mergeForm((target[key] ??= {}) as Json, value as Json);
    else target[key] = value === "true" ? true : value === "false" ? false : value;
  }
}

/** Updates metadata as Stripe does: the keys sent are set, an empty value removes one, and an empty string removes all. */
function mergeMetadata(target: Json, changes: unknown): void {
  if (changes === undefined) return;
  const merged = changes === "" ? {} : { ...(target.metadata as Json), ...(changes as Json) };
  target.metadata = Object.fromEntries(Object.entries(merged).filter(([, value]) => value !== ""));
}

/** Stripe's page size: `limit` (1..100) or 10 when omitted. */
function pageLimit(params: Json): number {
  const n = params.limit === undefined ? 10 : Number(params.limit);
  return Math.min(Math.max(Number.isFinite(n) && n > 0 ? Math.floor(n) : 10, 1), 100);
}

/** Paginates like Stripe: `starting_after` is the id of the last object of the previous page. */
function paginate(data: Json[], params: Json, path: string): Json {
  const limit = pageLimit(params);
  let start = 0;
  if (params.starting_after) {
    const idx = data.findIndex((o) => o.id === params.starting_after);
    start = idx === -1 ? data.length : idx + 1;
  }
  const page = data.slice(start, start + limit);
  return { object: "list", data: page, has_more: start + page.length < data.length, url: path };
}

function json(status: number, body: Json): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "request-id": "req_fake" },
  });
}

/** A missing object named in a parameter, unlike one named in the path, is a 400. */
function unknownCustomer(id: unknown): [number, Json] {
  return [400, notFound("customer", String(id))[1]];
}

function notFound(kind: string, id: string): [number, Json] {
  return [
    404,
    {
      error: {
        type: "invalid_request_error",
        code: "resource_missing",
        message: `No such ${kind}: '${id}'`,
      },
    },
  ];
}

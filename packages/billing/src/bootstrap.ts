import type Stripe from "stripe";
import { assertNotAnotherApps, indexByLookupKey } from "./checkout.js";
import { CatalogError, InvalidInputError } from "./errors.js";
import { tag } from "./ownership.js";
import { bootstrapPortal, type PortalSettings } from "./portal.js";
import type { BillingConfig } from "./types.js";

/** Amounts and names for the Stripe catalog. Amounts are in the currency's smallest unit (cents). */
export interface Catalog {
  currency: string;
  /** One entry per paid plan in the config. */
  plans: Record<string, { productName: string; unitAmount: number }>;
  overage: { productName: string; unitAmount: number; meterDisplayName: string };
  /** Texts and links on the Customer Portal. */
  portal?: PortalSettings;
}

export interface BootstrapResult {
  meterId: string;
  /** Price id per paid plan key, plus `overage`. */
  prices: Record<string, string>;
  /** The Customer Portal configuration createPortalSession uses. */
  portalConfigurationId: string;
  /** What this run created, for logging. Empty on a re-run. */
  created: string[];
  /** What this run changed back to the settings in code. Only the portal configuration can appear here. */
  updated: string[];
}

function assertAmount(name: string, n: number) {
  if (!Number.isInteger(n) || n <= 0) throw new InvalidInputError(name, `${name}.unitAmount must be a positive integer`);
}

/** Checkout and changePlan need every price to renew each month. A plan is charged per subscription, the overage by the meter. */
function assertMonthly(price: Stripe.Price, lookupKey: string, usageType: "licensed" | "metered") {
  const { interval, interval_count: count, usage_type: usage } = price.recurring ?? {};
  if (interval === "month" && count === 1 && usage === usageType) return;
  throw new CatalogError(
    `Price ${price.id} (${lookupKey}) must be a monthly ${usageType} price, but it is ${
      price.recurring ? `${usage}, every ${count} ${interval}` : "one-time"
    }; archive it or point the config at the right price`
  );
}

/**
 * Creates a price and returns its id. For 24 hours Stripe answers a repeated
 * create with the first response, so a price archived since then would be
 * returned as active.
 */
async function createPrice(stripe: Stripe, params: Stripe.PriceCreateParams, options: Stripe.RequestOptions): Promise<string> {
  const { id } = await stripe.prices.create(params, options);
  if (!(await stripe.prices.retrieve(id)).active) {
    throw new CatalogError(
      `Price ${id} (${params.lookup_key}) was created less than 24 hours ago and has been archived; unarchive it, or create its replacement in Stripe with the same lookup key`
    );
  }
  return id;
}

/** Stripe bills the wrong amount if a reused meter does not sum a per-customer `value`, so check it. */
function assertMeterSettings(meter: Stripe.Billing.Meter) {
  const bad = (setting: string, want: string, got: unknown) => {
    throw new CatalogError(
      `Meter ${meter.id} has ${setting} ${JSON.stringify(got)} but billing needs ${want}; fix or replace the meter in Stripe`
    );
  };
  if (meter.default_aggregation?.formula !== "sum") bad("default_aggregation.formula", `"sum"`, meter.default_aggregation?.formula);
  if (meter.customer_mapping?.type !== "by_id") bad("customer_mapping.type", `"by_id"`, meter.customer_mapping?.type);
  if (meter.customer_mapping.event_payload_key !== "stripe_customer_id") {
    bad("customer_mapping.event_payload_key", `"stripe_customer_id"`, meter.customer_mapping.event_payload_key);
  }
  if (meter.value_settings?.event_payload_key !== "value") {
    bad("value_settings.event_payload_key", `"value"`, meter.value_settings?.event_payload_key);
  }
  if (meter.event_time_window != null) bad("event_time_window", "none (not pre-aggregated)", meter.event_time_window);
}

/**
 * Creates the Billing Meter, products and prices the config refers to, and the
 * Customer Portal configuration, in a sandbox or live mode, if they do not
 * exist yet. Everything is found by lookup key (prices), event name (meter) or
 * metadata (portal), so re-running it creates nothing. A portal configuration
 * that was changed is set back; prices are never changed.
 *
 * Prices are created without `tax_behavior`, so they follow the account's
 * default tax behavior and Stripe Tax can be turned on later without replacing
 * them. Everything it creates is tagged with the config's `app`, and it refuses
 * to use a price, product or meter of another app. Every plan price carries `metadata.plan_key`. Subscription sync reads
 * it (planKeyForPrice) to recognise a grandfathered price after a newer price
 * takes over its lookup key. Bootstrap does not use it: it resolves prices only
 * by lookup key and throws if a key matches more than one active price.
 */
export async function bootstrapCatalog(
  stripe: Stripe,
  config: BillingConfig,
  catalog: Catalog
): Promise<BootstrapResult> {
  const paid = Object.entries(config.plans).filter(([key]) => key !== config.fallbackPlan);
  for (const [key] of paid) {
    const entry = catalog.plans[key];
    if (!entry) throw new InvalidInputError("catalog.plans", `catalog.plans has no entry for paid plan "${key}"`);
    assertAmount(`catalog.plans.${key}`, entry.unitAmount);
  }
  assertAmount("catalog.overage", catalog.overage.unitAmount);

  const created: string[] = [];

  // Every meter, active or not: an event name belongs to one meter, so an
  // inactive match cannot be replaced by creating another.
  let meter: Stripe.Billing.Meter | undefined;
  for await (const m of stripe.billing.meters.list({ limit: 100 })) {
    if (m.event_name === config.overage.meterEventName) {
      meter = m;
      break;
    }
  }
  if (meter && meter.status !== "active") {
    throw new CatalogError(
      `Meter ${meter.id} for event name "${config.overage.meterEventName}" exists but is ${meter.status}; reactivate it in Stripe`
    );
  }
  if (meter) assertMeterSettings(meter);
  const lookupKeys = [...paid.map(([, p]) => p.priceLookupKey!), config.overage.priceLookupKey];
  // Stripe accepts at most 10 lookup keys per list call.
  const existing: Stripe.Price[] = [];
  for (let i = 0; i < lookupKeys.length; i += 10) {
    const page = await stripe.prices.list({ lookup_keys: lookupKeys.slice(i, i + 10), active: true, limit: 100, expand: ["data.product"] });
    existing.push(...page.data);
  }
  // A meter has no metadata, so whose it is shows from the prices that bill it.
  // Two apps do not share one: either could archive it and stop the other's billing.
  if (meter) {
    for await (const price of stripe.prices.list({ recurring: { meter: meter.id }, limit: 100 })) {
      assertNotAnotherApps(config, `Meter ${meter.id} (${config.overage.meterEventName}), which price ${price.id} bills,`, price.metadata);
    }
  }
  for (const price of existing) {
    const what = `Price ${price.id} (lookup key ${price.lookup_key})`;
    assertNotAnotherApps(config, what, price.metadata);
    if (typeof price.product === "object" && !price.product.deleted) assertNotAnotherApps(config, what, price.product.metadata);
  }
  const byPrice = indexByLookupKey(existing);
  const byKey = new Map([...byPrice].map(([k, p]) => [k, p.id]));

  // Checked before creating anything, so a mismatch leaves no partial catalog.
  const overageFound = byKey.get(config.overage.priceLookupKey);
  if (overageFound) {
    const priceMeterId = byPrice.get(config.overage.priceLookupKey)!.recurring?.meter;
    if (!priceMeterId || priceMeterId !== meter?.id) {
      throw new CatalogError(
        `Price ${overageFound} (${config.overage.priceLookupKey}) bills meter ${priceMeterId ?? "none"}, but ${
          meter
            ? `the meter for event name "${config.overage.meterEventName}" is ${meter.id}`
            : `no meter exists for event name "${config.overage.meterEventName}"`
        }; archive the price or point the config at the right meter`
      );
    }
  }

  for (const lookupKey of lookupKeys) {
    const price = byPrice.get(lookupKey);
    if (price) assertMonthly(price, lookupKey, lookupKey === config.overage.priceLookupKey ? "metered" : "licensed");
  }

  // An existing price keeps billing its own amount whatever the catalog says, so
  // a difference is an error rather than something a run could appear to apply.
  const amounts = [...paid.map(([planKey, p]) => [p.priceLookupKey!, catalog.plans[planKey]!.unitAmount] as const), [config.overage.priceLookupKey, catalog.overage.unitAmount] as const];
  for (const [lookupKey, unitAmount] of amounts) {
    const price = byPrice.get(lookupKey);
    if (price && (price.unit_amount !== unitAmount || price.currency !== catalog.currency.toLowerCase())) {
      throw new CatalogError(
        `Price ${price.id} (${lookupKey}) is ${price.unit_amount} ${price.currency} in Stripe, but the catalog says ${unitAmount} ${catalog.currency}. ` +
          "Create the new price in Stripe with transfer_lookup_key, or correct the catalog"
      );
    }
  }

  // Creates carry idempotency keys derived from the event name and lookup keys,
  // so two runs racing within Stripe's 24-hour key window get the same objects.
  const key = (kind: string, name: string) => ({ idempotencyKey: `context-kit-billing:${kind}:${name}` });
  if (!meter) {
    meter = await stripe.billing.meters.create(
      {
        display_name: catalog.overage.meterDisplayName,
        event_name: config.overage.meterEventName,
        default_aggregation: { formula: "sum" },
        customer_mapping: { type: "by_id", event_payload_key: "stripe_customer_id" },
        value_settings: { event_payload_key: "value" },
      },
      key("meter", config.overage.meterEventName)
    );
    created.push(`meter ${meter.id}`);
  }

  const prices: Record<string, string> = {};

  for (const [planKey, plan] of paid) {
    const lookupKey = plan.priceLookupKey!;
    const found = byKey.get(lookupKey);
    if (found) {
      prices[planKey] = found;
      continue;
    }
    const product = await stripe.products.create(
      { name: catalog.plans[planKey]!.productName, metadata: tag(config, { plan_key: planKey }) },
      key("product", lookupKey)
    );
    const priceId = await createPrice(
      stripe,
      {
        product: product.id,
        currency: catalog.currency,
        unit_amount: catalog.plans[planKey]!.unitAmount,
        recurring: { interval: "month", usage_type: "licensed" },
        lookup_key: lookupKey,
        metadata: tag(config, { plan_key: planKey }),
      },
      key("price", lookupKey)
    );
    created.push(`product ${product.id}`, `price ${priceId} (${lookupKey})`);
    prices[planKey] = priceId;
  }

  if (overageFound) {
    prices.overage = overageFound;
  } else {
    const product = await stripe.products.create(
      { name: catalog.overage.productName, metadata: tag(config) },
      key("product", config.overage.priceLookupKey)
    );
    const priceId = await createPrice(
      stripe,
      {
        product: product.id,
        currency: catalog.currency,
        unit_amount: catalog.overage.unitAmount,
        recurring: { interval: "month", usage_type: "metered", meter: meter.id },
        lookup_key: config.overage.priceLookupKey,
        metadata: tag(config),
      },
      key("price", config.overage.priceLookupKey)
    );
    created.push(`product ${product.id}`, `price ${priceId} (${config.overage.priceLookupKey})`);
    prices.overage = priceId;
  }

  const portal = await bootstrapPortal(stripe, config, catalog.portal);
  if (portal.change === "created") created.push(`portal configuration ${portal.id}`);
  return {
    meterId: meter.id,
    prices,
    portalConfigurationId: portal.id,
    created,
    updated: portal.change === "updated" ? [`portal configuration ${portal.id}`] : [],
  };
}

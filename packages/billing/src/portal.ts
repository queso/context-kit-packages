import type Stripe from "stripe";
import { assertSubjectId, getCustomerId } from "./customers.js";
import type { BillingConfig, BillingContext } from "./types.js";

/** Texts and links on the Customer Portal. All optional. */
export interface PortalSettings {
  headline?: string;
  privacyPolicyUrl?: string;
  termsOfServiceUrl?: string;
  /** Where the portal's back link goes when a session does not set `returnUrl`. */
  defaultReturnUrl?: string;
}

/** Metadata key that marks the package's configuration. Its value is the app's meter event name, so apps sharing an account keep their own. */
const METADATA_KEY = "context_kit_billing";

/**
 * What a customer can do in the portal: change the card, read invoices, and
 * cancel at the end of the period. Plan changes are off because the portal
 * cannot update a subscription with a metered price, and pausing is off because
 * a paused subscription has no plan and still blocks a new Checkout.
 */
const FEATURES = {
  payment_method_update: { enabled: true },
  invoice_history: { enabled: true },
  subscription_cancel: { enabled: true, mode: "at_period_end", proration_behavior: "none" },
  subscription_update: { enabled: false },
  subscription_pause: { enabled: false },
  customer_update: { enabled: false },
} satisfies Stripe.BillingPortal.ConfigurationCreateParams.Features;

/** The settings of the configuration, separated out so their shape can be checked against stripe-mock. */
export function buildPortalParams(settings: PortalSettings) {
  const profile = {
    ...(settings.headline ? { headline: settings.headline } : {}),
    ...(settings.privacyPolicyUrl ? { privacy_policy_url: settings.privacyPolicyUrl } : {}),
    ...(settings.termsOfServiceUrl ? { terms_of_service_url: settings.termsOfServiceUrl } : {}),
  };
  return {
    features: FEATURES,
    ...(Object.keys(profile).length > 0 ? { business_profile: profile } : {}),
    ...(settings.defaultReturnUrl ? { default_return_url: settings.defaultReturnUrl } : {}),
  };
}

/** Whether every value in `want` is already in `have`. Fields Stripe adds are ignored. */
function contains(have: unknown, want: unknown): boolean {
  if (typeof want !== "object" || want === null) return have === want;
  return Object.entries(want).every(([key, value]) => contains((have as Record<string, unknown> | null | undefined)?.[key], value));
}

async function findConfiguration(
  stripe: Stripe,
  config: BillingConfig,
  params: Stripe.BillingPortal.ConfigurationListParams = {}
): Promise<Stripe.BillingPortal.Configuration | undefined> {
  for await (const c of stripe.billingPortal.configurations.list({ ...params, limit: 100 })) {
    if (c.metadata?.[METADATA_KEY] === config.overage.meterEventName) return c;
  }
  return undefined;
}

/**
 * Creates the app's Customer Portal configuration, or brings the existing one
 * back to these settings. It is found again by metadata, and createPortalSession
 * uses it. bootstrapCatalog runs this step.
 */
export async function bootstrapPortal(
  stripe: Stripe,
  config: BillingConfig,
  settings: PortalSettings = {}
): Promise<{ id: string; change: "created" | "updated" | null }> {
  const want = buildPortalParams(settings);
  const existing = await findConfiguration(stripe, config);
  if (existing) {
    if (contains(existing, { active: true, ...want })) return { id: existing.id, change: null };
    await stripe.billingPortal.configurations.update(existing.id, { active: true, ...want });
    return { id: existing.id, change: "updated" };
  }
  const created = await stripe.billingPortal.configurations.create(
    { ...want, metadata: { [METADATA_KEY]: config.overage.meterEventName } },
    // Like the catalog's creates: two runs racing get the same object.
    { idempotencyKey: `context-kit-billing:portal:${config.overage.meterEventName}` }
  );
  return { id: created.id, change: "created" };
}

/**
 * Creates a Customer Portal session (cards, invoices, cancellation) and returns
 * its URL. It uses the configuration bootstrapCatalog made unless `configuration`
 * names another. The portal cannot change a subscription that has a metered
 * price; plan changes go through changePlan.
 */
export async function createPortalSession(
  ctx: BillingContext,
  input: { subjectId: string; returnUrl: string; configuration?: string }
): Promise<{ url: string }> {
  assertSubjectId(input.subjectId);
  const customer = await getCustomerId(ctx.db, input.subjectId);
  if (!customer) throw new Error(`Subject ${input.subjectId} has no Stripe customer yet`);
  const configuration = input.configuration ?? (await findConfiguration(ctx.stripe, ctx.config, { active: true }))?.id;
  if (!configuration) {
    // The account's default configuration can offer things this package does not
    // support, and live mode may not have one at all.
    throw new Error("No Customer Portal configuration for this app in Stripe; run bootstrapCatalog first");
  }
  const session = await ctx.stripe.billingPortal.sessions.create({ customer, return_url: input.returnUrl, configuration });
  return { url: session.url };
}

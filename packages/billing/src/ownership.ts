import type { BillingConfig } from "./types.js";

type Metadata = Record<string, string> | null | undefined;

/**
 * Metadata key on every Stripe object the package creates. Its value is the
 * config's `app`, so several apps can share one Stripe account.
 */
export const APP_KEY = "context_kit_billing";

/** The metadata of a new object. */
export function tag(config: BillingConfig, metadata: Record<string, string> = {}): Record<string, string> {
  return { ...metadata, [APP_KEY]: config.app };
}

export function isOurs(config: BillingConfig, metadata: Metadata): boolean {
  return metadata?.[APP_KEY] === config.app;
}

/** The other app an object is tagged for, or null when it is this app's or has no tag. */
export function otherApp(config: BillingConfig, metadata: Metadata): string | null {
  const app = metadata?.[APP_KEY];
  return app && app !== config.app ? app : null;
}

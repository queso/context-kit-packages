/** The base of every error this package throws itself. Errors from Stripe and the database pass through as they are. */
export class BillingError extends Error {
  override readonly name: string = "BillingError";
}

/** The config, or an option passed to the package, is not valid. Found at startup, not caused by a customer. */
export class BillingConfigError extends BillingError {
  override readonly name = "BillingConfigError";
}

/** The products, prices, meter or portal configuration in Stripe do not fit the config. Usually `bootstrapCatalog` has not been run. */
export class CatalogError extends BillingError {
  override readonly name = "CatalogError";
}

/** An argument of a call is not valid. `field` names it. */
export class InvalidInputError extends BillingError {
  override readonly name = "InvalidInputError";
  constructor(readonly field: string, message: string) {
    super(message);
  }
}

/** The subject has no Stripe customer yet, so there is no portal to open. It gets one with its first Checkout. */
export class NoCustomerError extends BillingError {
  override readonly name = "NoCustomerError";
  constructor(readonly subjectId: string) {
    super(`Subject ${subjectId} has no Stripe customer yet`);
  }
}

/** The Checkout Session was opened for another subject, or by another app in the same Stripe account. */
export class CheckoutSessionMismatchError extends BillingError {
  override readonly name = "CheckoutSessionMismatchError";
  constructor(readonly sessionId: string, readonly subjectId: string) {
    super(`Checkout Session ${sessionId} belongs to another subject or another app`);
  }
}

/** Several Stripe customers carry the same subject. Someone has to remove the extra ones in Stripe. */
export class DuplicateCustomersError extends BillingError {
  override readonly name = "DuplicateCustomersError";
  constructor(readonly subjectId: string, readonly customerIds: string[]) {
    super(`Several Stripe customers carry subject_id ${subjectId}: ${customerIds.join(", ")}. Remove the duplicates.`);
  }
}

/** Other syncs of the same subscription kept storing newer states. Nothing is wrong with the data; try again. */
export class SyncConflictError extends BillingError {
  override readonly name = "SyncConflictError";
  constructor(readonly subscriptionId: string) {
    super(`Subscription ${subscriptionId} is being synced by too many others at once`);
  }
}

/** For `onError`: this app's subscription has a subject that is not known yet. The event is retried by Stripe. */
export class UnknownSubjectError extends BillingError {
  override readonly name = "UnknownSubjectError";
  constructor(readonly subscriptionId: string) {
    super(`Subscription ${subscriptionId} names no subject, and its customer is not mapped to one`);
  }
}

/** For `onError`: a subscription's metadata names another subject than its customer. Someone may be paying for a plan they do not have. */
export class SubjectMismatchError extends BillingError {
  override readonly name = "SubjectMismatchError";
  constructor(readonly subscriptionId: string) {
    super(`The metadata of subscription ${subscriptionId} names another subject than its customer is mapped to`);
  }
}

/** For `onError`: a usage row ended without being billed. `cause` is Stripe's error, if there was one. */
export class UsageNotBilledError extends BillingError {
  override readonly name = "UsageNotBilledError";
  constructor(
    readonly status: "failed" | "late" | "needs_review",
    readonly reason: string,
    options?: ErrorOptions
  ) {
    super(`usage was not billed (${status}): ${reason}`, options);
  }
}

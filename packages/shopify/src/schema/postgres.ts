import { isNull } from "drizzle-orm";
import {
  index,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  jsonb,
} from "drizzle-orm/pg-core";

const time = (name: string) => timestamp(name, { withTimezone: true });

export const installations = pgTable(
  "shopify_installations",
  {
    app: text("app").notNull(),
    shop: text("shop").notNull(),
    tenant: text("tenant").notNull(),
    shopId: text("shop_id").notNull(),
    installationId: text("installation_id").notNull(),
    generation: text("generation").notNull(),
    installedAt: time("installed_at").notNull(),
    status: text("status")
      .$type<"active" | "reauthorize" | "uninstalled">()
      .notNull(),
    credentials: text("credentials"),
    expires: time("expires").notNull(),
    refreshExpires: time("refresh_expires").notNull(),
    scopes: text("scopes").array().notNull(),
    scopesAt: time("scopes_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.app, t.shop] }),
    unique().on(t.app, t.shopId),
  ],
);

export const pendingGrants = pgTable(
  "shopify_pending_grants",
  {
    app: text("app").notNull(),
    shop: text("shop").notNull(),
    tenant: text("tenant").notNull(),
    generation: text("generation").notNull(),
    startedAt: time("started_at").notNull(),
    credentials: text("credentials"),
    expires: time("expires"),
    refreshExpires: time("refresh_expires"),
  },
  (t) => [primaryKey({ columns: [t.app, t.shop] })],
);

export const retirements = pgTable(
  "shopify_retirements",
  {
    app: text("app").notNull(),
    shop: text("shop").notNull(),
    shopId: text("shop_id").notNull(),
    tenant: text("tenant").notNull(),
    generation: text("generation").notNull(),
    cutoff: time("cutoff").notNull(),
    redactionQueuedAt: time("redaction_queued_at"),
  },
  (t) => [primaryKey({ columns: [t.app, t.shop, t.generation] })],
);

export const deliveries = pgTable(
  "shopify_deliveries",
  {
    app: text("app").notNull(),
    id: text("id").primaryKey(),
    deliveryId: text("delivery_id").notNull(),
    shop: text("shop").notNull(),
    shopId: text("shop_id"),
    topic: text("topic")
      .$type<
        | "app/uninstalled"
        | "app/scopes_update"
        | "shop/redact"
        | "customers/data_request"
        | "customers/redact"
      >()
      .notNull(),
    fingerprint: text("fingerprint").notNull(),
    payload: text("payload"),
    receivedAt: timestamp("received_at", { withTimezone: true, precision: 3 })
      .defaultNow()
      .notNull(),
    processedAt: time("processed_at"),
    decision: jsonb("decision").$type<{
      generation?: string;
      outcome: string;
    }>(),
  },
  (t) => [
    unique().on(t.app, t.deliveryId, t.fingerprint, t.topic),
    index().on(t.app, t.receivedAt, t.id).where(isNull(t.processedAt)),
    index().on(t.app, t.shop, t.processedAt),
    index().on(t.app, t.shop, t.topic, t.fingerprint),
  ],
);

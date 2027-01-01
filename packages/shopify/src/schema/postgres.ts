import {
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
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

export const deliveries = pgTable(
  "shopify_deliveries",
  {
    app: text("app").notNull(),
    id: text("id").notNull(),
    receivedAt: time("received_at").defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.app, t.id] })],
);

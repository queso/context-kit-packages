import { bigint, pgTable, text, timestamp } from "drizzle-orm/pg-core"

export * from "@context-kit/billing/schema/postgres"

export const accounts = pgTable("accounts", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
  login: text("login").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).defaultNow().notNull(),
})

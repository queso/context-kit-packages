import { bigint, index, integer, pgTable, text, timestamp } from "drizzle-orm/pg-core"

export * from "@context-kit/billing/schema/postgres"

export const accounts = pgTable("accounts", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
  login: text("login").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).defaultNow().notNull(),
})

/** The app's own usage ledger. The billing package never reads it. */
export const usageRecords = pgTable(
  "usage_records",
  {
    runId: text("run_id").primaryKey(),
    accountId: bigint("account_id", { mode: "number" }).notNull(),
    credits: integer("credits").notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true, mode: "date" }).notNull(),
  },
  // Every run adds up the account's month.
  (table) => [index("usage_records_account_received_idx").on(table.accountId, table.receivedAt)]
)

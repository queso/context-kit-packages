import { type BillingDb, computeOverage, type Entitlement } from "@context-kit/billing"
import { and, eq, gte, lt, ne, sql, sum } from "drizzle-orm"
import { db } from "@/db"
import { usageRecords } from "@/db/schema"
import { getBilling } from "@/lib/billing"

const month = (date: Date) => Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1)

/**
 * Credits an account has taken from its allowance in the UTC calendar month of `at`, leaving out one run if given.
 * Credits billed as overage are paid for separately, so they do not count.
 */
export async function creditsUsed(accountId: number, at: Date, exceptRunId = "", tx: BillingDb = db) {
  const monthStart = new Date(month(at))
  const monthEnd = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1))
  const [total] = await tx
    .select({ credits: sum(usageRecords.credits) })
    .from(usageRecords)
    .where(
      and(
        eq(usageRecords.accountId, accountId),
        gte(usageRecords.receivedAt, monthStart),
        lt(usageRecords.receivedAt, monthEnd),
        ne(usageRecords.runId, exceptRunId)
      )
    )
  const overage = await getBilling().getOverage(String(accountId), at, tx)
  return Math.max(0, Number(total?.credits ?? 0) - overage)
}

/** `admitted` is the entitlement from when the run was let in. Store it with the run. */
export async function recordUsage(
  run: typeof usageRecords.$inferInsert,
  admitted: Pick<Entitlement, "paid" | "allowance">
) {
  const billing = getBilling()
  const subjectId = String(run.accountId)
  // Before the transaction, so it does not need a second connection while holding one.
  const current = await billing.getEntitlement(subjectId)
  // The current allowance applies. The one that let the run in applies when the plan has ended since, or when the run belongs to an earlier month.
  const thisMonth = month(run.receivedAt) === month(new Date())
  const { paid, allowance } = current.paid && thisMonth ? current : admitted

  await db.transaction(async (tx) => {
    // One run at a time per account, so two concurrent runs cannot read the same total.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`usage:${subjectId}`}))`)
    const inserted = await tx.insert(usageRecords).values(run).onConflictDoNothing().returning()
    if (inserted.length === 0) return // this run is already recorded

    const usedBefore = await creditsUsed(run.accountId, run.receivedAt, run.runId, tx)
    const overage = paid ? computeOverage({ allowance, usedBefore, units: run.credits }) : 0
    await billing.enqueueUsage({ sourceId: run.runId, subjectId, value: overage, occurredAt: run.receivedAt }, tx)
  })
}

import { computeOverage } from "@context-kit/billing"
import { and, eq, gte, lt, ne, sql, sum } from "drizzle-orm"
import { db } from "@/db"
import { usageRecords } from "@/db/schema"
import { getBilling } from "@/lib/billing"

export async function recordUsage(run: typeof usageRecords.$inferInsert) {
  const billing = getBilling()
  const subjectId = String(run.accountId)
  // Before the transaction, so it does not need a second connection while holding one.
  const { paid, includedUnits } = await billing.getEntitlement(subjectId)

  const at = run.receivedAt
  const monthStart = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1))
  const monthEnd = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1))

  await db.transaction(async (tx) => {
    // One run at a time per account, so two concurrent runs cannot read the same total.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`usage:${subjectId}`}))`)
    const inserted = await tx.insert(usageRecords).values(run).onConflictDoNothing().returning()
    if (inserted.length === 0) return // this run is already recorded

    const [month] = await tx
      .select({ credits: sum(usageRecords.credits) })
      .from(usageRecords)
      .where(
        and(
          eq(usageRecords.accountId, run.accountId),
          gte(usageRecords.receivedAt, monthStart),
          lt(usageRecords.receivedAt, monthEnd),
          ne(usageRecords.runId, run.runId)
        )
      )
    const usedBefore = Number(month?.credits ?? 0)
    const overage = paid ? computeOverage({ includedUnits, usedBefore, units: run.credits }) : 0
    await billing.enqueueUsage({ sourceId: run.runId, subjectId, value: overage, occurredAt: at }, tx)
  })
}

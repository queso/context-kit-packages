import { computeOverage, type Entitlement } from "@context-kit/billing"
import { and, eq, gte, lt, ne, sql, sum } from "drizzle-orm"
import { db } from "@/db"
import { usageRecords } from "@/db/schema"
import { getBilling } from "@/lib/billing"

const month = (date: Date) => Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1)

/** Credits an account has used in the UTC calendar month of `at`, leaving out one run if given. */
export async function creditsUsed(accountId: number, at: Date, exceptRunId = "", tx: Pick<typeof db, "select"> = db) {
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
  return Number(total?.credits ?? 0)
}

/**
 * True when a change to `plan` would shrink the allowance below what the account has used this month.
 * A downgrade gives money back for the days left, so it must not follow use of the larger allowance.
 */
export async function isDowngradeAfterUse(accountId: number, plan: string) {
  const billing = getBilling()
  const allowance = billing.config.plans[plan]?.includedUnits
  if (allowance === undefined) return false // changePlan refuses an unknown plan
  const { includedUnits } = await billing.getEntitlement(String(accountId))
  return allowance < includedUnits && (await creditsUsed(accountId, new Date())) > allowance
}

/** `admitted` is the entitlement from when the run was let in. Store it with the run. */
export async function recordUsage(
  run: typeof usageRecords.$inferInsert,
  admitted: Pick<Entitlement, "paid" | "includedUnits">
) {
  const billing = getBilling()
  const subjectId = String(run.accountId)
  // Before the transaction, so it does not need a second connection while holding one.
  const current = await billing.getEntitlement(subjectId)
  // The plan that let the run in applies when that plan has ended since, or when the run belongs to an earlier month.
  const thisMonth = month(run.receivedAt) === month(new Date())
  const { paid, includedUnits } = current.paid && thisMonth ? current : admitted

  await db.transaction(async (tx) => {
    // One run at a time per account, so two concurrent runs cannot read the same total.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`usage:${subjectId}`}))`)
    const inserted = await tx.insert(usageRecords).values(run).onConflictDoNothing().returning()
    if (inserted.length === 0) return // this run is already recorded

    const usedBefore = await creditsUsed(run.accountId, run.receivedAt, run.runId, tx)
    const overage = paid ? computeOverage({ includedUnits, usedBefore, units: run.credits }) : 0
    await billing.enqueueUsage({ sourceId: run.runId, subjectId, value: overage, occurredAt: run.receivedAt }, tx)
  })
}

import { eq } from "drizzle-orm"
import { notFound } from "next/navigation"
import { db } from "@/db"
import { accounts } from "@/db/schema"

/**
 * Stand-in for an app's own check. This test app has no sign-in, so it only looks the account up.
 * A real one also refuses a visitor who is not signed in or may not manage the account's billing.
 */
export async function requireAccountAdmin(accountId: FormDataEntryValue | null) {
  const id = Number(accountId)
  const [account] = Number.isSafeInteger(id) ? await db.select().from(accounts).where(eq(accounts.id, id)) : []
  if (!account) notFound()
  return account
}

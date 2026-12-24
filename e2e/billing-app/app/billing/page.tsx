import { connection } from "next/server"
import { getBilling } from "@/lib/billing"

export default async function BillingPage() {
  await connection()
  const entitlement = await getBilling().getEntitlement("1")
  return <output>{JSON.stringify(entitlement)}</output>
}

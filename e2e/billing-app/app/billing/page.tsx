import { connection } from "next/server"
import { getBilling } from "@/lib/billing"

export default async function BillingPage() {
  await connection()
  const status = await getBilling().getBillingStatus("1")
  return <output>{JSON.stringify(status)}</output>
}

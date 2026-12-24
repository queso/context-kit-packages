// Run by scripts/consumer-check-billing.ts: two runs of a subscribed account, the second delivered twice,
// a run of an account whose plan ended while the run was working,
// a run of last month recorded after a change to a smaller plan,
// and a run of an account that joined Fleet today, 10 credits above what it has this month,
// and a run of an account that already has overage and then got a larger allowance.
import { getBilling } from "@/lib/billing"
import { recordUsage } from "@/lib/usage"

const receivedAt = new Date()
const pro = { paid: true, allowance: 250 }
await recordUsage({ runId: "run_1", accountId: 1, credits: 240, receivedAt }, pro)
await recordUsage({ runId: "run_2", accountId: 1, credits: 30, receivedAt }, pro)
await recordUsage({ runId: "run_2", accountId: 1, credits: 30, receivedAt }, pro)
await recordUsage({ runId: "run_3", accountId: 2, credits: 260, receivedAt }, pro)
const lastMonth = new Date(Date.UTC(receivedAt.getUTCFullYear(), receivedAt.getUTCMonth(), 0, 12))
await recordUsage({ runId: "run_4", accountId: 1, credits: 700, receivedAt: lastMonth }, { paid: true, allowance: 750 })
const joined = await getBilling().getEntitlement("3")
await recordUsage({ runId: "run_5", accountId: 3, credits: joined.allowance + 10, receivedAt }, joined)
await recordUsage({ runId: "run_6", accountId: 2, credits: 60, receivedAt }, { paid: true, allowance: 300 })
process.exit(0)

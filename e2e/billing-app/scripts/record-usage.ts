// Run by scripts/consumer-check-billing.ts: two runs of a subscribed account, the second delivered twice,
// a run of an account whose plan ended while the run was working,
// and a run of last month recorded after a change to a smaller plan.
import { recordUsage } from "@/lib/usage"

const receivedAt = new Date()
const pro = { paid: true, includedUnits: 250 }
await recordUsage({ runId: "run_1", accountId: 1, credits: 240, receivedAt }, pro)
await recordUsage({ runId: "run_2", accountId: 1, credits: 30, receivedAt }, pro)
await recordUsage({ runId: "run_2", accountId: 1, credits: 30, receivedAt }, pro)
await recordUsage({ runId: "run_3", accountId: 2, credits: 260, receivedAt }, pro)
const lastMonth = new Date(Date.UTC(receivedAt.getUTCFullYear(), receivedAt.getUTCMonth(), 0, 12))
await recordUsage({ runId: "run_4", accountId: 1, credits: 700, receivedAt: lastMonth }, { paid: true, includedUnits: 750 })
process.exit(0)

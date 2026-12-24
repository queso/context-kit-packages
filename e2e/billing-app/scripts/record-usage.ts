// Run by scripts/consumer-check-billing.ts: two runs of a subscribed account, the second delivered twice,
// and a run of an account whose plan ended while the run was working.
import { recordUsage } from "@/lib/usage"

const receivedAt = new Date()
const pro = { paid: true, includedUnits: 250 }
await recordUsage({ runId: "run_1", accountId: 1, credits: 240, receivedAt }, pro)
await recordUsage({ runId: "run_2", accountId: 1, credits: 30, receivedAt }, pro)
await recordUsage({ runId: "run_2", accountId: 1, credits: 30, receivedAt }, pro)
await recordUsage({ runId: "run_3", accountId: 2, credits: 260, receivedAt }, pro)
process.exit(0)

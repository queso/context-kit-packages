// Run by scripts/consumer-check-billing.ts: two runs of one account, the second delivered twice.
import { recordUsage } from "@/lib/usage"

const receivedAt = new Date()
await recordUsage({ runId: "run_1", accountId: 1, credits: 240, receivedAt })
await recordUsage({ runId: "run_2", accountId: 1, credits: 30, receivedAt })
await recordUsage({ runId: "run_2", accountId: 1, credits: 30, receivedAt })
process.exit(0)

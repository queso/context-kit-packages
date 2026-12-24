// Run by scripts/consumer-check-billing.ts: prints which changes the app refuses because of what the account has used.
import { isDowngradeAfterUse } from "@/lib/usage"

const refused = {
  overToPro: await isDowngradeAfterUse(3, "pro"),
  overToFleet: await isDowngradeAfterUse(3, "fleet"),
  underToPro: await isDowngradeAfterUse(4, "pro"),
}
console.log(JSON.stringify(refused))
process.exit(0)

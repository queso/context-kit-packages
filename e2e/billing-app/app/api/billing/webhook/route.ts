import { getBilling } from "@/lib/billing"

export async function POST(request: Request) {
  return getBilling().webhookHandler(request)
}

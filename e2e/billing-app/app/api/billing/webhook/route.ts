import { getBilling } from "@/lib/billing"

export async function POST(request: Request) {
  const handler = getBilling().webhookHandler
  if (!handler) return new Response("STRIPE_WEBHOOK_SECRET is not set", { status: 500 })
  return handler(request)
}

import { getBilling } from "@/lib/billing"

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) {
    return new Response("Unauthorized", { status: 401 })
  }
  // An error answers 500, so the scheduler reports it.
  return Response.json(await getBilling().reportPendingUsage())
}

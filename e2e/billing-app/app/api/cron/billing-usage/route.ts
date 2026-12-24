import { timingSafeEqual } from "node:crypto"
import { getBilling } from "@/lib/billing"

function fromScheduler(request: Request) {
  const secret = process.env.CRON_SECRET
  if (!secret) return false
  const expected = Buffer.from(`Bearer ${secret}`)
  const given = Buffer.from(request.headers.get("authorization") ?? "")
  // Takes the same time wherever the two differ. timingSafeEqual throws on buffers of different lengths.
  return given.length === expected.length && timingSafeEqual(given, expected)
}

export async function GET(request: Request) {
  if (!fromScheduler(request)) {
    return new Response("Unauthorized", { status: 401 })
  }
  // An error answers 500, so the scheduler reports it.
  return Response.json(await getBilling().reportPendingUsage())
}

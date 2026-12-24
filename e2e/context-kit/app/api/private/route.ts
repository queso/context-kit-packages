import { getSession } from "@context-kit/auth"
import { auth } from "@/lib/auth"

export async function GET() {
  const session = await getSession(auth)

  return Response.json({ email: session?.user.email ?? null })
}

import { requireUser } from "@context-kit/auth"
import { auth } from "@/lib/auth"

/** Outside the middleware's protectedRoutes, so requireUser() alone protects it. */
export default async function AccountPage() {
  const user = await requireUser(auth, { callbackUrl: "/account" })

  return <h1>Account of {user.email}</h1>
}

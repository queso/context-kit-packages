import { getUser, requireUser } from "@context-kit/auth"
import { UserButton } from "@context-kit/auth-ui"
import { auth } from "@/lib/auth"
import { WhoAmI } from "./who-am-i"

async function whoAmI(): Promise<string> {
  "use server"
  const user = await getUser(auth)
  return user?.email ?? "nobody"
}

export default async function DashboardPage() {
  const user = await requireUser(auth)

  return (
    <main className="p-8">
      <header className="flex justify-end">
        <UserButton />
      </header>
      <h1>Signed in as {user.email}</h1>
      <WhoAmI action={whoAmI} />
    </main>
  )
}

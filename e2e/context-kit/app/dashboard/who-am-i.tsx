"use client"

import { useState } from "react"

/** Calls a Server Action and shows its result, to check getUser() in one. */
export function WhoAmI({ action }: { action: () => Promise<string> }) {
  const [email, setEmail] = useState("")

  return (
    <button type="button" onClick={async () => setEmail(await action())}>
      Server Action says: {email}
    </button>
  )
}

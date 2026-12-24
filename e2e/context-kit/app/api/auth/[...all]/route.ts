import { toNextJsHandler } from "@context-kit/auth"
import { auth } from "@/lib/auth"

export const { GET, POST } = toNextJsHandler(auth)

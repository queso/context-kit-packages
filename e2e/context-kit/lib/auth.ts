import { createAuth } from "@context-kit/auth"
import { db, getDialect } from "@/db"

export const auth = createAuth({
  db,
  dialect: getDialect(),
  disableSignUp: true,
})

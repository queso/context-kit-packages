import { headers } from "next/headers"

/** Shows a request header that only the middleware sets, so it proves that it was forwarded. */
export default async function NoncePage() {
  return <output>{(await headers()).get("x-nonce")}</output>
}

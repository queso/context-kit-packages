import { headers } from "next/headers";
import { redirect } from "next/navigation";
import type { AuthInstance, RequireSessionOptions, SessionData } from "./types";

/**
 * Returns the current session data from cookies, or null if unauthenticated.
 *
 * Reads the request headers via Next.js `headers()` and delegates to
 * Better Auth's `auth.api.getSession()`. Safe to call in Server Components,
 * Route Handlers and Server Actions. Returns null, and does not throw, on a
 * missing or expired session.
 *
 * It never extends the session. A Server Component cannot set cookies, so
 * extending here would move the expiry in the database while the browser's
 * cookie kept the old one. The client's `useSession()` calls
 * `/api/auth/get-session`, which extends both.
 */
export async function getSession(
  auth: AuthInstance
): Promise<SessionData | null> {
  const reqHeaders = await headers();
  const result = await auth.api.getSession({
    headers: reqHeaders,
    query: { disableRefresh: true },
  });
  if (!result) return null;
  return {
    user: result.user,
    session: result.session,
    expiresAt:
      result.session.expiresAt instanceof Date
        ? result.session.expiresAt.toISOString()
        : String(result.session.expiresAt),
  };
}

/**
 * Returns the current authenticated user, or null if unauthenticated.
 *
 * Convenience wrapper over `getSession` that returns just the user object.
 */
export async function getUser(
  auth: AuthInstance
): Promise<SessionData["user"] | null> {
  const session = await getSession(auth);
  return session?.user ?? null;
}

/**
 * Returns the current session data, or redirects to the sign-in page.
 *
 * For Server Components and Server Actions. In a Route Handler that serves an
 * API, use `getSession` and return a 401 instead.
 */
export async function requireSession(
  auth: AuthInstance,
  options: RequireSessionOptions = {}
): Promise<SessionData> {
  const session = await getSession(auth);
  if (session) return session;

  const { signInPath = "/sign-in", callbackUrl } = options;
  redirect(
    callbackUrl
      ? `${signInPath}${signInPath.includes("?") ? "&" : "?"}callbackUrl=${encodeURIComponent(callbackUrl)}`
      : signInPath
  );
}

/**
 * Returns the current user, or redirects to the sign-in page. One line makes a
 * page require a login: `const user = await requireUser(auth);`
 */
export async function requireUser(
  auth: AuthInstance,
  options: RequireSessionOptions = {}
): Promise<SessionData["user"]> {
  return (await requireSession(auth, options)).user;
}

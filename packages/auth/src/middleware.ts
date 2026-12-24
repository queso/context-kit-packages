import { NextResponse } from "next/server";
import type { NextFetchEvent, NextRequest } from "next/server";
import type { AuthInstance, MiddlewareConfig, MiddlewareInit } from "./types";

export type { MiddlewareConfig, MiddlewareInit } from "./types";

/** Better Auth's default mount point, used when the instance has no basePath. */
const DEFAULT_AUTH_BASE_PATH = "/api/auth";

/**
 * True when `pathname` is `prefix` or a path below it, compared on whole
 * segments. `"/"` means the root page alone: these prefixes open routes, and an
 * app with its sign-in form at `/` must not end up fully open.
 */
function isAtOrBelow(pathname: string, prefix: string): boolean {
  const base = prefix.replace(/\/+$/, "");
  if (base === "") return pathname === "/";
  return pathname === base || pathname.startsWith(`${base}/`);
}

/** `RegExp.test` advances `lastIndex` on a `g` or `y` pattern, so reset it first. */
function testPattern(pattern: RegExp, pathname: string): boolean {
  pattern.lastIndex = 0;
  return pattern.test(pathname);
}

/**
 * The spellings of a request path to check. `/%64ashboard` can reach the
 * `/dashboard` page, so a percent-encoded path is also checked decoded.
 */
function spellings(pathname: string): string[] {
  try {
    const decoded = decodeURIComponent(pathname);
    return decoded === pathname ? [pathname] : [pathname, decoded];
  } catch {
    return [pathname];
  }
}

/**
 * Creates a Next.js middleware function that protects routes based on
 * authentication status.
 *
 * - A request outside `protectedRoutes`, or inside `publicRoutes`, continues
 *   via `NextResponse.next()`, with `requestHeaders` if you pass them.
 * - So does a request with a valid session.
 * - Otherwise a path under `/api` gets a 401 JSON response, and any other path
 *   a redirect to `signInPath` with the original path and query in `callbackUrl`.
 *
 * A middleware that does other work can call it in place of its own
 * `NextResponse.next()` and set headers on the response it returns.
 */
export function createAuthMiddleware(
  auth: AuthInstance,
  config: MiddlewareConfig
): (request: NextRequest, init?: MiddlewareInit | NextFetchEvent) => Promise<NextResponse> {
  const { protectedRoutes, publicRoutes = [], signInPath = "/sign-in" } = config;
  const authBasePath = auth.options?.basePath ?? DEFAULT_AUTH_BASE_PATH;
  const signInPathname = new URL(signInPath, "http://local.invalid").pathname;
  const openRoutes = [signInPathname, authBasePath, ...publicRoutes];

  return async (request, init) => {
    // Next.js passes its event here when the function is exported as the middleware itself.
    const headers = init && "requestHeaders" in init ? init.requestHeaders : undefined;
    const proceed = () => (headers ? NextResponse.next({ request: { headers } }) : NextResponse.next());

    const url = new URL(request.url);
    const { pathname } = url;
    const paths = spellings(pathname);

    // When the raw and decoded paths disagree, the request stays protected:
    // either spelling is enough to protect it, and both are needed to open it.
    const isProtected = paths.some((path) =>
      protectedRoutes.some((pattern) =>
        typeof pattern === "string" ? path.startsWith(pattern) : testPattern(pattern, path)
      )
    );
    if (!isProtected) return proceed();

    const isOpen = paths.every((path) =>
      openRoutes.some((pattern) =>
        typeof pattern === "string" ? isAtOrBelow(path, pattern) : testPattern(pattern, path)
      )
    );
    if (isOpen) return proceed();

    // disableRefresh: this call cannot send the renewed cookie to the browser,
    // so it must not move the expiry in the database either. See session.ts.
    const session = await auth.api.getSession({
      headers: request.headers,
      query: { disableRefresh: true },
    });
    if (session) return proceed();

    if (paths.some((path) => isAtOrBelow(path, "/api"))) {
      return new NextResponse(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      });
    }

    // `_rsc` is Next's cache-busting parameter on client navigations.
    url.searchParams.delete("_rsc");
    const redirectUrl = new URL(signInPath, url.origin);
    // One leading slash: a browser reads "//host/path" as a URL on another host.
    const callbackPath = pathname.replace(/^\/+/, "/");
    redirectUrl.searchParams.set("callbackUrl", `${callbackPath}${url.search}`);
    return NextResponse.redirect(redirectUrl.toString(), 302);
  };
}

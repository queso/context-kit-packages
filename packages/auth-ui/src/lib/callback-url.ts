/**
 * Reduces an untrusted `callbackUrl` to a path on this site, or null.
 *
 * The value comes from the query string, so anyone can write it into a link.
 * Resolving it with the URL parser catches the forms a browser treats as
 * another host, such as `//evil.example` and `/\evil.example`.
 */
export function toLocalPath(value: string | null | undefined): string | null {
  if (!value?.startsWith("/")) return null;
  const base = "http://local.invalid";
  try {
    const url = new URL(value, base);
    const path = `${url.pathname}${url.search}${url.hash}`;
    // "/.//evil.example" stays on `base` but its normalized path starts with "//".
    return url.origin === base && !path.startsWith("//") ? path : null;
  } catch {
    return null;
  }
}

/**
 * Where to go after signing in: the page's `?callbackUrl=` (which the auth
 * middleware sets) if it is a path on this site, otherwise `fallback`.
 *
 * Call it from an event handler. Reading the query there instead of with
 * `useSearchParams()` keeps the page free of a Suspense boundary.
 */
export function resolveCallbackUrl(fallback: string): string {
  if (typeof window === "undefined") return fallback;
  const requested = new URLSearchParams(window.location.search).get("callbackUrl");
  return toLocalPath(requested) ?? fallback;
}

/**
 * The same destination as an absolute URL, for `signIn.social()`. Better Auth
 * refuses some valid relative paths, such as `/files/a%2Fb`, with a 403.
 */
export function resolveSocialCallbackUrl(fallback: string): string {
  const destination = resolveCallbackUrl(fallback);
  return typeof window === "undefined" ? destination : new URL(destination, window.location.origin).href;
}

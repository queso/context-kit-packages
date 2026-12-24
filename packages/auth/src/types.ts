import type { betterAuth, BetterAuthPlugin, SocialProviders, User, Session } from "better-auth";

// Re-export Better Auth plugin types so consumers can extend without importing better-auth directly
export type { BetterAuthPlugin, SocialProviders, User, Session };

/**
 * Password strength rules for email/password authentication.
 */
export interface PasswordRules {
  /** Minimum password length. Defaults to 8. */
  minLength?: number;
  /** Maximum password length. Defaults to 128. */
  maxLength?: number;
}

/**
 * The database dialect the auth tables live in.
 */
export type AuthDialect = "sqlite" | "postgres";

/**
 * Configuration for the auth package, passed to `createAuth()`.
 *
 * Wraps Better Auth's options with a Drizzle-native interface.
 */
export interface AuthConfig {
  /**
   * Your app's Drizzle database instance — e.g. `import { db } from "@/db"`
   * in a context-kit app.
   *
   * Any Drizzle instance works (libsql, better-sqlite3, postgres-js,
   * node-postgres, ...). Typed as `object` because Drizzle's types are
   * generic over the consumer's schema.
   */
  db: object;

  /**
   * Which database `db` points at. In a context-kit app pass `getDialect()`
   * from `@/db` so the two cannot drift.
   */
  dialect: AuthDialect;

  /**
   * Session expiration duration in seconds.
   * @default 604800 (7 days)
   */
  sessionDuration?: number;

  /**
   * Turns public sign-up off. The server refuses `POST /api/auth/sign-up/email`
   * with a 400, and a social sign-in never creates a user. Create users with `createUser()` or the `context-kit-auth
   * create-user` command.
   * @default false
   */
  disableSignUp?: boolean;

  /**
   * Password validation rules for email/password auth.
   */
  passwordRules?: PasswordRules;

  /**
   * Social OAuth provider configuration.
   *
   * Uses record-style config matching Better Auth's format:
   * @example
   * ```ts
   * socialProviders: {
   *   google: { clientId: "...", clientSecret: "..." },
   *   github: { clientId: "...", clientSecret: "..." },
   * }
   * ```
   */
  socialProviders?: SocialProviders;

  /**
   * Override for the BETTER_AUTH_SECRET environment variable.
   * If not set, Better Auth reads from process.env.BETTER_AUTH_SECRET.
   */
  secret?: string;

  /**
   * Override for the BETTER_AUTH_URL environment variable.
   * If not set, Better Auth reads from process.env.BETTER_AUTH_URL.
   */
  baseURL?: string;

  /**
   * Callback invoked when a password reset email should be sent.
   * @param data - The user, the reset URL, and the raw token.
   */
  sendResetPasswordEmail?: (data: {
    user: User;
    url: string;
    token: string;
  }) => Promise<void>;
}

/**
 * The configured auth instance returned by `createAuth()`.
 *
 * Preserves Better Auth's full generic type information so consumers
 * can access the complete typed API (e.g. `auth.api`, `auth.$Infer`).
 */
export type AuthInstance = ReturnType<typeof betterAuth>;

/**
 * Session data returned from session lookups.
 *
 * Combines Better Auth's Session and User models with an explicit expiry field.
 */
export interface SessionData {
  /** The authenticated user. */
  user: User;
  /** The session record from the database. */
  session: Session;
  /** ISO timestamp string at which this session expires. */
  expiresAt: string;
}

/**
 * Options for `requireSession()` and `requireUser()`.
 */
export interface RequireSessionOptions {
  /**
   * The path to redirect unauthenticated users to.
   * @default "/sign-in"
   */
  signInPath?: string;

  /**
   * Path to return to after signing in, sent as `?callbackUrl=`. A Server
   * Component cannot read its own path, so pass it if you want the redirect
   * back. The middleware fills this in on its own.
   */
  callbackUrl?: string;
}

/**
 * Input for `createUser()`.
 */
export interface CreateUserInput {
  email: string;
  password: string;
  /** Display name. Defaults to the email address. */
  name?: string;
}

/**
 * Configuration for the Next.js middleware that protects routes.
 */
export interface MiddlewareConfig {
  /**
   * Array of route path patterns to protect.
   * Unauthenticated requests to these paths are redirected to `signInPath`,
   * or get a 401 if the path is under `/api`.
   *
   * A string matches every path that starts with it. `"/"` protects everything
   * the middleware runs on.
   * @example ["/dashboard", "/settings", /^\/admin/]
   */
  protectedRoutes: Array<string | RegExp>;

  /**
   * Paths to leave open even though `protectedRoutes` covers them, such as
   * webhook receivers and OAuth callbacks from other services.
   *
   * A string matches that path and everything below it, on whole path
   * segments: `"/api/webhooks"` matches `/api/webhooks/shopify` and does not
   * match `/api/webhooks-admin`. `"/"` matches the root page only.
   *
   * `signInPath` and Better Auth's own routes (`/api/auth`) are always open.
   * @example ["/api/webhooks", "/api/oauth"]
   */
  publicRoutes?: Array<string | RegExp>;

  /**
   * The path to redirect unauthenticated users to.
   * @default "/sign-in"
   */
  signInPath?: string;
}

/**
 * Second argument of the function `createAuthMiddleware()` returns.
 */
export interface MiddlewareInit {
  /**
   * Headers the page or Route Handler gets in place of the request's own, when
   * the request is let through. Start from a copy of `request.headers`, because
   * a header left out here is removed. Next.js reads the script nonce from the
   * `Content-Security-Policy` header among these.
   */
  requestHeaders?: Headers;
}

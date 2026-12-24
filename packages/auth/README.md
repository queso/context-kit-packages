# @context-kit/auth

Authentication for [context-kit](https://github.com/queso/context-kit) projects, powered by [Better Auth](https://www.better-auth.com/) + Drizzle.

Pre-configured for Next.js App Router. Install it, add your env vars, wire up a route handler, and you have auth.

## What You Get

- Email/password authentication (enabled by default)
- An option that turns public sign-up off on the server, and a command that creates users
- OAuth social providers (Google, GitHub, etc.)
- Session management with secure cookies
- Drizzle adapter for user/session/account storage, with schema modules for SQLite and Postgres
- Server-side helpers for App Router (`getSession`, `getUser`, `requireSession`, `requireUser`)
- Route-protecting middleware with pattern matching and public exceptions
- Client-side React hooks via a separate entry point

## Planned

- `@context-kit/auth/plugins/org` -- Multi-tenancy with organizations, invites, and role-based access
- `@context-kit/auth/plugins/2fa` -- Two-factor authentication

## Installation

```bash
bun add https://github.com/queso/context-kit-packages/releases/download/auth-v0.3.0/context-kit-auth-0.3.0.tgz
```

Each release attaches a tarball to a [GitHub release](https://github.com/queso/context-kit-packages/releases). The package is not on npm yet, so `bun add @context-kit/auth` does not work. To install a different version, change both version numbers in the URL.

### Peer Dependencies

- `drizzle-orm` ^0.45.2 (the range Better Auth 1.7 accepts)
- `next` >= 14.0.0 (optional; required for the session helpers and middleware)

Keep a single copy of `drizzle-orm` in your app. The package's tables must come from the same `drizzle-orm` your app's `db` instance was built with.

## Environment Variables

Set these in your `.env` file:

```bash
BETTER_AUTH_SECRET=your-random-secret-here
BETTER_AUTH_URL=http://localhost:3000
```

Both are required. Generate the secret with `openssl rand -base64 32`. `BETTER_AUTH_URL` is the origin people open in the browser, for example `https://app.example.com`. Better Auth refuses requests from any other origin with a 403. You can also pass both via the `secret` and `baseURL` config options, but environment variables are recommended.

`createAuth()` throws when either is missing, and `next build` and `bun test` both load the module that calls it:

- For a build without the real values, such as a Docker image build, set placeholders. The server reads the real values when it starts, so pass placeholders to the build step only and do not leave them in the final image. A server that starts with a placeholder secret signs sessions with a value anyone can read in your repository. The same applies to `DATABASE_URL`, which context-kit requires in production and which `getDialect()` reads. The build does not connect to the database.
- For context-kit's tests, set them next to `DATABASE_URL` in `test/preload.ts`:

  ```ts
  process.env.BETTER_AUTH_SECRET ??= "test-only-secret-0123456789abcdefghij"
  process.env.BETTER_AUTH_URL ??= "http://localhost:3000"
  ```

## Database Schema

The package ships the `user`, `session`, `account`, and `verification` tables as Drizzle schema modules, one per dialect. Re-export the module for your dialect from your app's schema file:

```ts
// db/schema/sqlite.ts
export * from "@context-kit/auth/schema/sqlite"
```

```ts
// db/schema/postgres.ts
export * from "@context-kit/auth/schema/postgres"
```

Replace the `export {}` line that context-kit's empty schema file ends with. An app that only ever runs on Postgres needs the line in `db/schema/postgres.ts` alone. An app that must run on either database needs it in both. Then generate and apply the migration:

```bash
bun run db:generate   # writes a plain-SQL migration creating the four tables
bun run db:migrate
```

Your app owns the migration history. When a future version of this package changes the schema, your next `bun run db:generate` produces the diff migration. Review it and commit it like any other.

The package passes its own schema to the Better Auth adapter, so auth works at runtime even if your `db` instance has no auth schema attached. The re-export line is still required: it is what lets drizzle-kit see the tables and generate the migration.

Column names are `snake_case` and table names are singular, matching Better Auth's Drizzle CLI output.

MySQL is not supported.

## Quick Start

The steps below are for an app made from [context-kit](https://github.com/queso/context-kit). `scripts/consumer-check.ts` in this repository applies the same steps to a fresh clone on Postgres in CI and signs in with a browser.

### 1. Create the Auth Instance

Create `lib/auth.ts`:

```ts
import { createAuth } from "@context-kit/auth"
import { db, getDialect } from "@/db"

export const auth = createAuth({
  db,
  dialect: getDialect(),
  disableSignUp: true,
})
```

Leave `disableSignUp` out if anyone may register. See [Closed Sign-Up](#closed-sign-up).

Pass `getDialect()` rather than a literal so `dialect` cannot drift from whatever `DATABASE_URL` points at. Do not import `server-only` in this file: the `create-user` command loads it outside Next.js.

### 2. Wire Up the API Route Handler

Create `app/api/auth/[...all]/route.ts`:

```ts
import { toNextJsHandler } from "@context-kit/auth"
import { auth } from "@/lib/auth"

export const { GET, POST } = toNextJsHandler(auth)
```

This exposes all Better Auth endpoints under `/api/auth/*`.

### 3. Require a Login on a Page

`requireUser` returns the user, or redirects to `/sign-in`:

```tsx
import { requireUser } from "@context-kit/auth"
import { auth } from "@/lib/auth"

export default async function DashboardPage() {
  const user = await requireUser(auth)

  return <h1>Welcome, {user.name}</h1>
}
```

All four helpers take the auth instance and work in Server Components, Route Handlers and Server Actions:

| Helper | Signed in | Signed out |
|--------|-----------|------------|
| `getSession(auth)` | `{ user, session, expiresAt }` | `null` |
| `getUser(auth)` | the user | `null` |
| `requireSession(auth, options?)` | `{ user, session, expiresAt }` | redirects |
| `requireUser(auth, options?)` | the user | redirects |

`options` is `{ signInPath?, callbackUrl? }`. A Server Component cannot read its own path, so pass `callbackUrl: "/account"` if the page is not covered by the middleware and you want the user sent back to it. In a Route Handler that serves an API, use `getSession` and return a 401 yourself.

A page under a `loading.tsx`, which context-kit has at the root, starts streaming before `requireUser` runs. The redirect then arrives inside a 200 response and the browser follows it. The page's own content is never sent. The middleware runs earlier and sends a real 302.

Call `requireUser` or `getUser` in every page, Route Handler and Server Action that needs a login, also when the middleware covers the path. The middleware matches URLs, and a Server Action is posted to the URL of whatever page calls it.

### 4. Protect Routes with Middleware

context-kit has a `middleware.ts` that handles CORS, rate limits and logging for `/api`. Next.js 16 still runs that file, and prints a notice that the name `proxy.ts` replaces it. Four changes add auth to it:

1. Add the imports, and create the auth middleware below them:

   ```ts
   import { createAuthMiddleware } from "@context-kit/auth/middleware"
   import { auth } from "@/lib/auth"
   ```

   ```ts
   const authMiddleware = createAuthMiddleware(auth, {
     protectedRoutes: ["/dashboard", "/api"],
     publicRoutes: ["/api/health", "/api/webhooks"],
   })
   ```

2. Add the pages to protect to the matcher. The middleware only runs on paths it lists:

   ```ts
   export const config = {
     matcher: ["/api/:path*", "/dashboard/:path*"],
   }
   ```

3. At the top of the `middleware` function, hand pages to the auth middleware. The rest of the function is for `/api`:

   ```ts
   if (!request.nextUrl.pathname.startsWith("/api/")) return authMiddleware(request)
   ```

4. Further down, replace `const response = NextResponse.next()`. A 401 then gets the same CORS headers, correlation ID, rate limit and log line as any other API response:

   ```ts
   const response = await authMiddleware(request)
   ```

context-kit's `__tests__/middleware.test.ts` checks the old matcher and sends its requests to `/api/test`, which now needs a login. Update the matcher it expects, and send its requests to `/api/health`.

Keep `export const runtime = "nodejs"`. The auth middleware reads the session from the database.

The rules:

- A page request without a session gets a 302 to `signInPath` (default `/sign-in`), with the original path and query in `?callbackUrl=`.
- A request under `/api` without a session gets a 401 with `{"error":"Unauthorized"}`.
- `protectedRoutes` strings match every path that starts with them. `"/dashboard"` also covers `/dashboards`. Use a RegExp for anything narrower.
- `publicRoutes` strings match on whole path segments. `"/api/webhooks"` opens `/api/webhooks/shopify` and does not open `/api/webhooks-admin`. `"/"` opens the root page only.
- `signInPath` and `/api/auth` are always open.

If auth is all your middleware does, export it directly:

```ts
export default createAuthMiddleware(auth, { protectedRoutes: ["/dashboard"] })
```

#### API routes that other services call

A webhook receiver or an OAuth callback from another service has no session, so the middleware must let it through. Two ways to do that:

- **List it in `publicRoutes`**, as above. Everything else under `/api` stays protected, so a new API route is closed until you open it. Put the receivers under one prefix, for example `app/api/webhooks/shopify/route.ts` and `app/api/oauth/tiktok/callback/route.ts` with `publicRoutes: ["/api/health", "/api/webhooks", "/api/oauth"]`.
- **Leave `/api` out of `protectedRoutes`** and call `getSession(auth)` in each Route Handler that needs a login.

The middleware does not check who is calling a public route. Verify the sender in the Route Handler, for example the HMAC signature of a webhook or the `state` value of an OAuth callback. Do not put other services' callbacks under `/api/auth`, which belongs to Better Auth.

### 5. Client-Side Auth (React)

Import from the `/client` entry point -- this is a separate bundle that includes React dependencies:

```ts
"use client"

import { createAuthClient } from "@context-kit/auth/client"

const authClient = createAuthClient()

export default function SignInButton() {
  const handleSignIn = async () => {
    await authClient.signIn.email({
      email: "user@example.com",
      password: "securepassword",
    });
  };

  return <button onClick={handleSignIn}>Sign In</button>;
}
```

`createAuthClient` is a direct re-export from `better-auth/react`. See the [Better Auth React docs](https://www.better-auth.com/docs/reference/react) for the full client API. `authClient.signOut()` signs out. [`@context-kit/auth-ui`](https://github.com/queso/context-kit-packages/tree/main/packages/auth-ui) has ready-made sign-in pages and a user menu built on it.

## Closed Sign-Up

For an app whose users you create yourself, pass `disableSignUp: true` to `createAuth`:

- `POST /api/auth/sign-up/email` answers 400 with the code `EMAIL_PASSWORD_SIGN_UP_DISABLED`.
- Signing in with a social provider works only for a user who already has that provider linked, or whose email is verified. A user you create with the command below has neither. They sign in with the password first, then link the provider with `authClient.linkSocial({ provider: "google" })`.
- If you use `@context-kit/auth-ui`, also set `disableSignUp` on its `AuthProvider`, which removes the sign-up link and page.

### Creating users

After the migration has run, create the first user from the project root:

```bash
bun run context-kit-auth create-user --email you@example.com --name "Your Name" --password-stdin
```

Type the password, press Enter, then Ctrl-D. The password shows on the screen as you type. To feed it from a password manager or a file instead, pipe it in: `pass show app/admin | bun run context-kit-auth create-user --email you@example.com --password-stdin`.

| Option | Description |
|--------|-------------|
| `--email <email>` | Required |
| `--password-stdin` | Read the password from standard input |
| `--password <password>` | Pass the password as an argument. It ends up in your shell history |
| `--name <name>` | Display name. Default: the email address |
| `--auth <file>` | Module that exports `auth`. Default: `lib/auth.ts` or `src/lib/auth.ts` |

The command runs on Bun and imports your `lib/auth.ts`, so it uses your app's `.env`, database and password rules. It fails if the email is taken. To create a user in another database, set the environment for that one command: `DATABASE_URL=postgres://... bun run context-kit-auth create-user ...`.

From your own server code, such as a seed script or an admin page, call the function. It goes around the closed sign-up endpoint, so check who is asking first:

```ts
import { createUser } from "@context-kit/auth"
import { auth } from "@/lib/auth"

await createUser(auth, { email: "you@example.com", password, name: "Your Name" })
```

## Session Lifetime

A session lasts `sessionDuration` (default 7 days). The server helpers and the middleware read it and never extend it, because neither can send the browser a new cookie. The client's `useSession()` calls `/api/auth/get-session`, which extends the database row and the cookie together, at most once a day. `UserButton` from `@context-kit/auth-ui` uses it. In an app that never calls `useSession()`, people sign in again after `sessionDuration`.

## Configuration Reference

The `createAuth` function accepts an `AuthConfig` object:

| Option | Type | Required | Default | Description |
|--------|------|----------|---------|-------------|
| `db` | `object` | Yes | -- | Your app's Drizzle database instance (`import { db } from "@/db"`) |
| `dialect` | `AuthDialect` (`"sqlite" \| "postgres"`) | Yes | -- | Which dialect `db` talks to -- pass `getDialect()` from `@/db` |
| `secret` | `string` | No | `process.env.BETTER_AUTH_SECRET` | Auth secret for signing tokens |
| `baseURL` | `string` | No | `process.env.BETTER_AUTH_URL` | Base URL of your application |
| `disableSignUp` | `boolean` | No | `false` | Turn public sign-up off on the server. See [Closed Sign-Up](#closed-sign-up) |
| `sessionDuration` | `number` | No | `604800` (7 days) | Session expiration in seconds |
| `passwordRules` | `PasswordRules` | No | `{ minLength: 8, maxLength: 128 }` | Password validation rules |
| `socialProviders` | `SocialProviders` | No | -- | OAuth provider config (see below) |
| `sendResetPasswordEmail` | `(data) => Promise<void>` | No | -- | Callback to send password reset emails |

### Social Providers

Configure OAuth providers by passing a `socialProviders` object. Each provider requires `clientId` and `clientSecret`:

```ts
const auth = createAuth({
  db,
  dialect: getDialect(),
  socialProviders: {
    google: {
      clientId: process.env.GOOGLE_CLIENT_ID!,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET!,
    },
    github: {
      clientId: process.env.GITHUB_CLIENT_ID!,
      clientSecret: process.env.GITHUB_CLIENT_SECRET!,
    },
  },
});
```

Both `clientId` and `clientSecret` are validated at startup, so a missing value throws immediately.

### Password Rules

Customize password validation:

```ts
const auth = createAuth({
  db,
  dialect: getDialect(),
  passwordRules: {
    minLength: 12,
    maxLength: 256,
  },
});
```

## Package Entry Points

| Import Path | Contents | Use In |
|-------------|----------|--------|
| `@context-kit/auth` | `createAuth`, `toNextJsHandler`, `getSession`, `getUser`, `requireSession`, `requireUser`, `createUser`, all types | Server Components, Route Handlers, Server Actions |
| `@context-kit/auth/client` | `createAuthClient` | Client Components (`"use client"`) |
| `@context-kit/auth/middleware` | `createAuthMiddleware`, `MiddlewareConfig` | Next.js Middleware |
| `@context-kit/auth/schema/sqlite` | `user`, `session`, `account`, `verification` tables and relations | `db/schema/sqlite.ts` |
| `@context-kit/auth/schema/postgres` | `user`, `session`, `account`, `verification` tables and relations | `db/schema/postgres.ts` |

## TypeScript Types

All types are exported from the main entry point:

```ts
import type {
  AuthConfig,
  AuthDialect,
  AuthInstance,
  CreateUserInput,
  SessionData,
  MiddlewareConfig,
  RequireSessionOptions,
  PasswordRules,
  // Re-exports from better-auth
  BetterAuthPlugin,
  SocialProviders,
  User,
  Session,
} from "@context-kit/auth";
```

## Why Better Auth?

- TypeScript-first with full type safety
- Plugin architecture (2FA, organizations, roles) maps cleanly to our package model
- Drizzle adapter out of the box
- Framework-agnostic core with first-class Next.js support
- Open source -- no vendor lock-in at the foundation layer

## License

MIT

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

`options` is `{ signInPath?, callbackUrl? }`. A Server Component cannot read its own path, so pass `callbackUrl: "/account"` if the page is not under the middleware's `protectedRoutes` and you want the user sent back to it. In a Route Handler that serves an API, use `getSession` and return a 401 yourself.

A page under a `loading.tsx`, which context-kit has at the root, starts streaming before `requireUser` runs. The redirect then arrives inside a 200 response and the browser follows it. The page's own content is never sent. The middleware runs earlier and sends a real 302.

Call `requireUser` or `getUser` in every page, Route Handler and Server Action that needs a login, also when the middleware covers the path. The middleware matches URLs, and a Server Action is posted to the URL of whatever page calls it.

### 4. Protect Routes and Allow Next.js's Scripts

context-kit's `middleware.ts` handles CORS, rate limits and logging for `/api`. This step makes it check the session too. It also makes it send each page a Content Security Policy with a nonce, because context-kit's own policy, `script-src 'self'`, blocks the inline scripts Next.js puts in every page. Without the nonce no client component works, and that includes a sign-in form ([context-kit#12](https://github.com/queso/context-kit/issues/12)).

**`middleware.ts`**

1. Add the imports:

   ```ts
   import { createAuthMiddleware } from "@context-kit/auth/middleware"
   import { auth } from "@/lib/auth"
   import { buildContentSecurityPolicy } from "@/lib/security-headers"
   ```

2. Run it on everything except Next.js's static files, its image endpoint and the favicon. Each page needs its own nonce, and a page the middleware skips has no policy at all. Keep the `/`, `\\.` and `$` as they are: without them the matcher also skips the 404 page of a path such as `/favicon.icox`:

   ```ts
   export const config = {
     matcher: ["/((?!_next/static/|_next/image$|favicon\\.ico$).*)"],
   }
   ```

3. Above the `middleware` function, add:

   ```ts
   const authMiddleware = createAuthMiddleware(auth, {
     protectedRoutes: ["/dashboard", "/api"],
     publicRoutes: ["/api/health", "/api/webhooks"],
   })

   async function pageMiddleware(request: NextRequest) {
     const nonce = btoa(crypto.randomUUID())
     const policy = buildContentSecurityPolicy(process.env.NODE_ENV, nonce)

     // Next.js reads the nonce from this request header and puts it on its own scripts.
     const requestHeaders = new Headers(request.headers)
     requestHeaders.set("Content-Security-Policy", policy)
     requestHeaders.set("X-Nonce", nonce)

     const response = await authMiddleware(request, { requestHeaders })
     response.headers.set("Content-Security-Policy", policy)
     return response
   }
   ```

4. Make this the first line of the `middleware` function. The rest of the function is for `/api`:

   ```ts
   if (!request.nextUrl.pathname.startsWith("/api/")) return pageMiddleware(request)
   ```

5. Further down, replace `const response = NextResponse.next()`. A 401 then gets the same CORS headers, correlation ID, rate limit and log line as any other API response:

   ```ts
   const response = await authMiddleware(request)
   ```

Keep `export const runtime = "nodejs"`. The auth middleware reads the session from the database.

**`lib/security-headers.ts`**: export `buildContentSecurityPolicy`, give it a `nonce` parameter, and replace its `scriptSrc`:

```ts
export function buildContentSecurityPolicy(env: string, nonce?: string): string {
  const scriptSrc = [
    "script-src 'self'",
    nonce && `'nonce-${nonce}' 'strict-dynamic'`,
    env === "development" && "'unsafe-eval'",
  ]
    .filter(Boolean)
    .join(" ")
```

**`next.config.ts`**: send the policy without a nonce to `/api` only. A browser enforces every policy it gets, so a page must not get both:

```ts
async headers() {
  const isPolicy = ({ key }: { key: string }) => key === "Content-Security-Policy"
  return [
    { source: "/:path*", headers: getSecurityHeaders().filter((header) => !isPolicy(header)) },
    { source: "/api/:path*", headers: getSecurityHeaders().filter(isPolicy) },
  ]
},
```

**`app/layout.tsx`**: render pages on each request. A page rendered at build time has no nonce on its scripts:

```tsx
import { connection } from "next/server"
```

```tsx
export default async function RootLayout({
```

```tsx
await connection()
```

The last line goes first in the function body. Every page is then rendered by the server for each request, which is the cost of a nonce.

If you add a `<Script>` of your own, pass it the nonce: `nonce={(await headers()).get("x-nonce") ?? undefined}`.

One test in context-kit's `__tests__/middleware.test.ts` checks the old matcher, so update the matcher it expects. The others send requests to `/api/test`, which now gets a 401, and still pass.

#### `middleware.ts` or `proxy.ts`

Next.js 16 renamed `middleware.ts` to `proxy.ts`. It still runs `middleware.ts` and prints a deprecation notice. The steps above use `middleware.ts` because context-kit has that file and its tests import it. To switch, rename the file to `proxy.ts` and the function to `proxy`, and delete `export const runtime`, which Next.js does not allow in `proxy.ts`. In `__tests__/middleware.test.ts`, import `proxy` from `../proxy` and remove the `runtime` test, or `next build` fails on the old import. Everything else stays the same. An app has one of the two files, never both.

#### Which requests get through

- A page request without a session gets a 302 to `signInPath` (default `/sign-in`), with the original path and query in `?callbackUrl=`.
- A request under `/api` without a session gets a 401 with `{"error":"Unauthorized"}`.
- `protectedRoutes` strings match every path that starts with them. `"/dashboard"` also covers `/dashboards`. Use a RegExp for anything narrower.
- `publicRoutes` strings match on whole path segments. `"/api/webhooks"` opens `/api/webhooks/shopify` and does not open `/api/webhooks-admin`. `"/"` opens the root page only.
- `signInPath` and `/api/auth` are always open.
- `authMiddleware(request, { requestHeaders })` forwards those headers to the page in place of the request's own, when it lets the request through.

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
bun run context-kit-auth create-user --email you@example.com --name "Your Name"
```

It asks for the password twice and does not show it. To take it from a password manager or a file instead, pipe it in: `pass show app/admin | bun run context-kit-auth create-user --email you@example.com --password-stdin`.

| Option | Description |
|--------|-------------|
| `--email <email>` | Required |
| `--password-stdin` | Read the password from standard input. Required in a script, where there is no terminal to ask on |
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
| `@context-kit/auth/middleware` | `createAuthMiddleware`, `MiddlewareConfig`, `MiddlewareInit` | Next.js Middleware |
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

# context-kit-packages

Official packages for [context-kit](https://github.com/queso/context-kit), the opinionated Next.js starter built for AI-assisted development.

These packages are designed to be installed into a context-kit project (or any Next.js + Drizzle stack on SQLite or PostgreSQL) and provide common SaaS functionality with a "fix once, inherit everywhere" model. Update a package version and every project gets the fix.

## Packages

| Package | Description | Status |
|---------|-------------|--------|
| [`@context-kit/auth`](./packages/auth) | Authentication powered by Better Auth with Drizzle, pre-configured for Next.js App Router | 0.3.0 |
| [`@context-kit/auth-ui`](./packages/auth-ui) | Pre-built auth UI components for Next.js App Router (forms, pages, router, CLI) | 0.2.0 |
| [`@context-kit/error-tracker`](./packages/error-tracker) | Browser and server error tracking with a self-hosted ingestion and query API, source map resolution and a CLI, stored in the app's own database via Drizzle | 0.2.0 |
| [`@context-kit/billing`](./packages/billing) | Stripe subscriptions, plan changes, the Customer Portal, metered overage, webhook handling and plan gating, stored in the app's own Postgres database via Drizzle. Its README has a [step-by-step guide](./packages/billing#adding-billing-to-a-nextjs-app) | 0.1.0 |
| [`@context-kit/feature-flags`](./packages/feature-flags) | Typed feature flags for Next.js, Hono and Nakama servers, read from any OFREP flag server such as GO Feature Flag, with the last good value or a default when it is down | 0.1.0 |
| [`@context-kit/shopify`](./packages/shopify) | Shopify installations, worker GraphQL access and webhooks with Drizzle Postgres | 0.1.0 pending |

Nothing is published to npm yet. Each package is released as a tarball attached to a [GitHub release](https://github.com/queso/context-kit-packages/releases), and each package's README has its install line. [docs/releasing.md](./docs/releasing.md) describes how to cut a release.

## Philosophy

- **Packages, not code drops.** Bug fixes and improvements reach a project as a version bump. Until the packages are on npm, that means changing the version in the tarball URL. After that, `bun update` does it.
- **Opinionated defaults, escape hatches available.** Each package works out of the box with context-kit conventions but can be configured for different setups.
- **Drizzle-native.** Packages ship Drizzle schema modules you spread into your own `db/schema`; migrations stay app-owned, so a package bump shows up as a generated migration.
- **App Router first.** Server Components, Server Actions, Route Handlers. No Pages Router support.

## Future Packages

| Package | Description |
|---------|-------------|
| `@context-kit/email` | Transactional email with React Email + Resend (or any provider) |
| `@context-kit/analytics` | Privacy-friendly analytics (Plausible, PostHog, or similar) |
| `@context-kit/rate-limit` | Rate limiting middleware for API routes |

## Development

This is a Bun workspace monorepo.

```bash
bun install
bun run build
bun run typecheck
bun run test
bun run pack-check   # pack each package, install the tarball into an empty project, import every export
bun run consumer-check   # install auth and auth-ui into a fresh context-kit clone and sign in; needs Chrome and DATABASE_URL pointing at a Postgres server
bun run consumer-check:billing   # install billing into e2e/billing-app, migrate, build and call it; needs DATABASE_URL pointing at a Postgres server
```

## License

MIT

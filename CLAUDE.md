# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What This Is

A Bun workspace monorepo of official packages for [context-kit](https://github.com/queso/context-kit), an opinionated Next.js starter for AI-assisted development. Packages provide common SaaS functionality (auth, billing, etc.) that propagate fixes via version updates rather than code drops.

## Development

```bash
bun install                                   # install all workspace deps
bun --filter @context-kit/auth build          # build the auth package (tsup)
bun --filter @context-kit/auth dev            # build in watch mode
bun --filter @context-kit/auth typecheck      # type-check without emitting
bun --filter @context-kit/auth-ui build       # build the auth-ui package
bun --filter @context-kit/auth-ui test        # run auth-ui tests
bun --filter @context-kit/error-tracker build # build the error-tracker package
bun --filter @context-kit/error-tracker test  # run error-tracker tests
bun --filter @context-kit/billing build       # build the billing package
bun --filter @context-kit/billing test        # run billing tests (offline; see its README for stripe-mock, Postgres and live Stripe)
bun --filter @context-kit/feature-flags build # build the feature-flags package, including the Nakama file
bun --filter @context-kit/feature-flags test  # run feature-flags tests (offline)
bun --filter @context-kit/shopify build       # build the Shopify package
bun --filter @context-kit/shopify test        # offline fixtures with PGlite or SHOPIFY_TEST_DATABASE_URL
bun --filter @context-kit/shopify typecheck   # type-check the Shopify package
bun run consumer-check:shopify                # after build, needs Node and disposable SHOPIFY_TEST_DATABASE_URL for migration, tests and Next.js build
bun run pack-check                            # after build: pack each package, install it into an empty project, import every export, typecheck with TypeScript 7
bun run consumer-check                        # after build, needs DATABASE_URL (Postgres) and Chrome: install auth and auth-ui into a fresh context-kit clone and sign in
bun run consumer-check:billing                # after build, needs DATABASE_URL (Postgres) and Node: install billing into e2e/billing-app, migrate, build and call it
```

`scripts/consumer-check.ts` applies the setup steps from the auth and auth-ui READMEs and fails if a README no longer contains a step, so change both together. `scripts/consumer-check-billing.ts` does the same with the billing README and the files in `e2e/billing-app`.

Releases are tarballs attached to GitHub releases, cut by pushing a `<package>-v<version>` tag. Steps are in `docs/releasing.md`.

## Architecture

- **Monorepo layout:** `packages/<name>/` — each directory is a separate npm package under the `@context-kit` scope
- **Stack assumptions:** Next.js App Router, Drizzle, TypeScript
- **No Pages Router support** — Server Components, Server Actions, and Route Handlers only
- **Drizzle-native:** packages export Drizzle schema modules the consumer re-exports from its own `db/schema/<dialect>.ts`; the consumer owns the migrations, so a package bump surfaces as a generated migration

### Packages

| Package | Path | Status |
|---------|------|--------|
| `@context-kit/auth` | `packages/auth` | 0.3.0 — Better Auth + Drizzle, with a `context-kit-auth create-user` command |
| `@context-kit/auth-ui` | `packages/auth-ui` | 0.2.0 — Auth UI components for Next.js App Router |
| `@context-kit/error-tracker` | `packages/error-tracker` | 0.2.0 — Browser and server error tracking with a self-hosted ingestion and query API, source map resolution and a CLI, stored in the app's own database via Drizzle |
| `@context-kit/billing` | `packages/billing` | 0.1.0 — Stripe subscriptions, plan changes, Customer Portal, metered overage, webhooks and plan gating on Postgres via Drizzle |
| `@context-kit/feature-flags` | `packages/feature-flags` | 0.1.0 — Typed feature flags over OpenFeature and OFREP for Next.js, Hono and Nakama servers |
| `@context-kit/shopify` | `packages/shopify` | 0.1.0 pending — Shopify installations, worker GraphQL access and webhooks on Postgres via Drizzle |

## A(i)-Team Integration

This project uses the A(i)-Team plugin for PRD-driven development.

### When to Use A(i)-Team

Use the A(i)-Team workflow when:
- Implementing features from a PRD document
- Working on multi-file changes that benefit from TDD
- Building features that need structured test → implement → review flow

### Commands

- `/ateam plan <prd-file>` - Decompose a PRD into tracked work items
- `/ateam run` - Execute the mission with parallel agents
- `/ateam status` - Check current progress
- `/ateam resume` - Resume an interrupted mission

### Workflow

1. Place your PRD in the `prd/` directory
2. Run `/ateam plan prd/your-feature.md`
3. Run `/ateam run` to execute

The A(i)-Team will:
- Break down the PRD into testable units
- Write tests first (TDD)
- Implement to pass tests
- Review each feature
- Probe for bugs
- Update documentation and commit

**Do NOT** work on PRD features directly without using `/ateam plan` first.

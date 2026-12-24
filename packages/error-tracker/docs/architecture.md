# Architecture

The error-tracker is split into two halves: a **client module** that instruments the browser and a **server module** that receives, resolves, and stores errors.

## Data Flow

```
Browser                                    Server
┌──────────────────────┐                  ┌──────────────────────────────┐
│                      │                  │                              │
│  ErrorBoundary ──┐   │   POST           │  Rate Limiter                │
│  window.onerror ─┤   │  /api/errors     │       │                      │
│  unhandledrejection ─┤ ──────────────►  │  Auth Check (secret header)  │
│  console.error ──┘   │  fire-and-forget │       │                      │
│      │               │                  │  Source Map Resolution       │
│   reporter.ts        │                  │       │                      │
│   (builds payload,   │                  │  Fingerprint                 │
│    sends fetch,      │                  │       │                      │
│    never awaits)     │                  │  Upsert → client_error       │
│                      │                  │                              │
└──────────────────────┘                  └──────────────────────────────┘
```

The server half never opens its own connection. It writes through the `db` instance the app passes to `createErrorHandlers`, so errors land in the same database, the same pool, and the same transaction semantics as the rest of the app.

## Client Module

### Entry Point: `createErrorTracker(options)`

The factory in `src/factory.ts` creates a configured tracker instance. It returns:

- **`init()`** - installs `window.onerror` and `unhandledrejection` listeners; optionally patches `console.error`. Returns a cleanup function that removes all listeners.
- **`ErrorBoundary`** - a React class component with `config` pre-bound via `defaultProps`, so consumers use it without passing config.

### Reporter (`src/reporter.ts`)

All error sources funnel into `reportError()`, which:

1. **Loop prevention** - checks if the error stack contains `@context-kit/error-tracker` (the package itself) and skips reporting to prevent infinite loops
2. **Payload construction** - builds a JSON body with message, stack, componentStack, URL, userAgent, environment, and timestamp
3. **Auth header** - if `token` and `secretHeaderName` are configured, attaches the token as a request header
4. **Fire-and-forget** - calls `fetch()` with `keepalive: true` and without `await`, so the request finishes even if the page unloads or navigates. Browsers reject a keepalive request when in-flight keepalive bodies would exceed 64 KB in total; any rejection other than a timeout is retried once without `keepalive`. A second failure is caught and swallowed

### Error Sources

| Source | File | Captures |
|--------|------|----------|
| React render errors | `error-boundary.tsx` | `componentDidCatch`, captures error + component stack |
| Uncaught exceptions | `init.ts` | `window.onerror`, error, source, line, column |
| Unhandled rejections | `init.ts` | `unhandledrejection` event, serializes the rejection reason |
| Console errors | `console-patch.ts` | Wraps `console.error`, opt-in via `patchConsoleError: true` |

### Stack Truncation

Both `reporter.ts` (client-side) and `ingestion.ts` (server-side) truncate `stack` and `componentStack` at 10,000 characters, `message` at 2,000, `url` at 2,048, `userAgent` at 1,024 and `environment` at 64 to prevent oversized payloads and database bloat. The caps count characters, not bytes, so the reporter also measures the UTF-8 encoded body and, if it exceeds 64 KB, drops `componentStack` and then `stack`. A report therefore never exceeds the server's 64 KB body limit. The browser's 64 KB keepalive quota covers all in-flight keepalive requests together, so no per-report cap can guarantee it; the retry without `keepalive` covers that case.

## Server Module

### Entry Point: `createErrorHandlers(config)`

The factory in `src/server.ts` composes the server-side pipeline. `config` carries `db` (the app's Drizzle instance) and `dialect` (`"sqlite" | "postgres"`), which the package uses to pick the matching schema module and the matching upsert builder.

1. **Rate limiter** (`src/server/rate-limiter.ts`) - per-IP fixed window; the counter resets once `windowMs` elapses since the window opened, applied to both POST and GET
2. **Source map resolution** (`src/server/source-map-resolver.ts`) - if `sourceMapDir` is configured, resolves the stack before ingestion
3. **Ingestion handler** (`src/server/ingestion.ts`) - validates, fingerprints, and upserts
4. **Query handler** (`src/server/query.ts`) - filtered read access to stored errors

### Ingestion Pipeline

```
Request → Auth Check → Parse JSON → Validate → Truncate Stacks
    → Parse Frames → Compute Fingerprint
    → INSERT ... ON CONFLICT (fingerprint) DO UPDATE
    → Response
```

**Fingerprinting:** SHA-256 of `message | frame1 | frame2 | frame3` where each frame is `file:line:column:functionName`. Uses resolved frames when available so the same logical error from different builds produces a stable fingerprint.

**Deduplication:** one statement, no read-then-write. The insert targets the unique `fingerprint` column; on conflict the update:

- sets `occurrences` to `occurrences + 1`
- sets `last_seen_at` to the server's clock at ingestion (the client payload carries no timestamp, so a client cannot backdate it)
- keeps the stored `resolved_stack` unless the incoming report carries one
- sets `resolved_at` to `NULL`

So there is exactly one row per fingerprint for the life of the table, and an error marked resolved is reopened the next time it fires. It reappears in `error-tracker tail` and in `resolved=false` queries, which is the signal that the fix did not hold.

**Concurrency:** the database resolves races on the unique index. Two simultaneous reports of the same error produce one row with `occurrences` at 2. There is no application-level retry or error-code fallback.

### Stack Frame Parsing

A shared parser (`src/server/parse-stack.ts`) is used by both the fingerprinting logic and the source map resolver. It handles V8-style stack traces with both file paths and full URLs:

```
at MyComponent (http://localhost:3000/_next/static/chunks/app-abc123.js:42:15)
at /app/.next/static/chunks/main-def456.js:100:8
```

### Query Handler

Supports filtering by `env`, `since` (ISO timestamp), `fingerprint`, and `resolved` (boolean). Pagination is offset-based with a max limit of 200 per request. Results are Drizzle rows, so the JSON keys are the schema's TypeScript property names (`lastSeenAt`, `resolvedAt`, `componentStack`, `resolvedStack`, `userAgent`) even though the columns are snake_case.

## File Structure

```
src/
├── index.ts              # Client barrel export
├── server.ts             # Server barrel export + createErrorHandlers factory
├── types.ts              # Shared types (ErrorTrackerConfig, ErrorPayload, StackFrame,
│                         #   ErrorTrackerDialect, DatabaseConfig)
├── factory.ts            # createErrorTracker client factory
├── reporter.ts           # Fire-and-forget error reporter
├── init.ts               # Global error listener installation
├── error-boundary.tsx    # React ErrorBoundary component
├── console-patch.ts      # console.error monkey-patch (opt-in)
├── cli.ts                # CLI entry point (tail, resolve) + runTail / runResolve
├── schema/
│   ├── sqlite.ts         # client_error table for SQLite
│   └── postgres.ts       # client_error table for PostgreSQL
└── server/
    ├── auth.ts           # Constant-time token comparison + prod no-token warning
    ├── connect.ts        # DATABASE_URL parsing and driver selection for the CLI
    ├── ingestion.ts      # POST handler + fingerprint + upsert
    ├── query.ts          # GET handler with filters
    ├── rate-limiter.ts   # Per-IP fixed-window rate limiting
    ├── source-map-resolver.ts  # Stack resolution with LRU cache
    ├── parse-stack.ts    # Shared V8 stack frame regex parser
    └── store.ts          # The package's only database access point (per-dialect Drizzle store behind one interface)
```

## Package Exports

```json
{
  ".":                 "dist/index.js",            // Client: createErrorTracker, ErrorBoundary, types
  "./server":          "dist/server.js",           // Server: createErrorHandlers, createRateLimiter, ...
  "./cli":             "dist/cli.js",              // runTail, runResolve for scripts
  "./schema/sqlite":   "dist/schema/sqlite.js",    // client_error table for db/schema/sqlite.ts
  "./schema/postgres": "dist/schema/postgres.js"   // client_error table for db/schema/postgres.ts
}
```

The `bin` field maps the `error-tracker` binary to the same `dist/cli.js`.

## Server Reporter (`src/server/server-reporter.ts`)

`createServerErrorReporter({ db, dialect })` returns `onRequestError`, for Next's `instrumentation.ts`, and `reportServerError`, for code that catches its own errors. Both build the same `OccurrenceValues` the ingestion handler builds and write through the same `store.recordOccurrence` upsert, so server rows share the occurrence counter and the reopen-on-recurrence behaviour. The differences are `source: "server"`, the `route`, `method` and `tag` columns, and the fingerprint.

```
error ─► breaker admits? (no: return at once)
      ─► describe (name, message, stack; tolerant of throwing getters)
      ─► drop Drizzle params, mask secrets (src/server/redact.ts), cap lengths
      ─► strip query string from route, validate method
      ─► computeServerFingerprint ─► race(store.recordOccurrence, timeoutMs)
      ─► tell the breaker ─► resolve
```

`computeServerFingerprint` hashes the error name, the cleaned message, the route pattern and the function names of the top three frames. It leaves out file paths, chunk names, lines and columns, which a production build changes on every deploy.

The reporter reads only `context.routePath`, `context.routeType` and `request.method` from Next's arguments. `request.path` and `request.headers` are never touched, so a query string, a cookie or an authorization header cannot reach the row.

The returned promise always resolves. A write that rejects or outlives `timeoutMs` counts as a failure; a late write is left to the driver and its eventual rejection is absorbed so it never becomes an unhandled rejection. Failures feed a breaker: after `breaker.failures` in a row (3) it skips writes for `breaker.cooldownMs` (30 s), then lets one trial write through. It logs the first failure of a streak (the root cause only, since Drizzle's wrapper error lists the parameters), the opening and the closing.

## Design Decisions

**Why not Sentry/GlitchTip?** Context-kit apps already have a database. Writing errors to it removes the external service dependency, works offline, and gives AI coding tools direct SQL access.

**Why the app's Drizzle instance instead of a connection string?** The route handlers run inside the app, which already has a configured, pooled `db`. Taking `db` keeps the package out of the connection-management business and means a package bump can never open a second pool. The CLI is the exception: it runs outside the app, so it reads `DATABASE_URL` and constructs its own client.

**Why ship a schema module per dialect instead of one copy-paste model?** The consumer re-exports the module from `db/schema/<dialect>.ts` and runs `bun run db:generate`, so drizzle-kit produces the migration and the app owns the history. A schema change in a later version arrives as a reviewable diff migration rather than a docs instruction to edit a model by hand.

**Why fire-and-forget?** Error reporting must never degrade the user experience. The `fetch` is not awaited, and any failure (network down, server error) is caught and dropped.

**Why one table for browser and server errors?** The fingerprint, counter, resolve and reopen logic, the query API and the CLI already exist for `client_error`. A `source` column with a `client` default is an additive migration and leaves every 0.1.0 row valid, where a second table would duplicate all of it.

**Why a separate fingerprint for server errors?** The browser fingerprint includes file, line and column, which `resolvedStack` keeps stable across builds. Server stacks have no such resolution yet, and their chunk names and positions change on every deploy, so the server fingerprint keeps only what survives a rebuild: name, message, route and function names.

**Why a breaker?** Next.js waits for `onRequestError` before sending a route handler's error response. Without a breaker, every failing request during a database outage would wait the full timeout and add a log line.

**Why a bounded wait instead of fire-and-forget on the server?** On a serverless platform the process may be frozen as soon as the response is sent, so an unawaited write can be lost. Awaiting with a time limit keeps the write likely to land while capping how long a broken database can delay a response.

**Why SHA-256 fingerprinting?** Deterministic, fast, and collision-resistant enough for error grouping. Using the top 3 resolved frames (not raw frames) keeps fingerprints stable across builds.

**Why `defaultProps` for the factory ErrorBoundary?** The factory needs to pre-bind config so consumers can use `<ErrorBoundary>` without passing a config prop. `defaultProps` is the standard React pattern for this: it allows consumers to override config if needed while providing a sensible default.

**Why a single upsert instead of a dedup window?** A read-then-write dedup path has to decide what counts as "the same error, recently enough", and it has to handle the race where two requests both read nothing and both insert. The unique `fingerprint` column already answers both. One row per fingerprint, the database increments the counter, and the window option disappears along with the class of bugs it created.

**Why reopen a resolved error instead of inserting a new row?** The fingerprint identifies the error, not the incident. A second row would split the occurrence count and hide the history of the first. Clearing `resolved_at` puts the same row back in the unresolved list with its full count and its original `created_at` intact.

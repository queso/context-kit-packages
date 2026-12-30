# Changelog

All notable changes to `@context-kit/feature-flags` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.1.0] - 2026-12-30

First release.

### Added

- `createFlags(list, { url, apiKey, coldStartMs?, refreshMs?, log? })` for Next.js, Hono and other Node.js or Bun servers. `flags.get(name, context?)` returns a value typed by the flag's own list
- One bulk OFREP request reads all flags of a context, at the first use and then every 10 seconds in the background
- A failed read, a missing flag or a value outside the flag's list leaves the last good value, or the default from the code. Only the first read of a context can wait, 200 ms at most
- `dist/nakama/feature-flags.ts`, the same for a Nakama server's TypeScript module, with one background match that reads the values into `nk.localcache`

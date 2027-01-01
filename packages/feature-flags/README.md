# @context-kit/feature-flags

Typed feature flags for Next.js, Hono and [Nakama](https://heroiclabs.com/nakama/) servers. The values come from a flag server that speaks [OFREP](https://openfeature.dev/specification/appendix-c/), OpenFeature's HTTP protocol, for example the [GO Feature Flag](https://gofeatureflag.org) relay proxy.

An app keeps working when the flag server does not. A read is answered from memory, a failure leaves the last good value in place, and a flag without one has the default from the code.

## Installation

The first release of this package is still pending. It will attach a tarball to a [GitHub release](https://github.com/queso/context-kit-packages/releases), and the install command will have this form, with the released version in both places:

```bash
bun add https://github.com/queso/context-kit-packages/releases/download/feature-flags-v<version>/context-kit-feature-flags-<version>.tgz
```

The package is not on npm, so `bun add @context-kit/feature-flags` does not work.

It needs Node.js 20 or later, or Bun.

## Next.js and Hono

List the app's flags in one file. A flag is on or off, or one of a list of texts. The default is what the app does today.

```ts
// lib/flags.ts
import { createFlags } from "@context-kit/feature-flags";

export const flags = createFlags(
  {
    "new-dashboard": { default: false },
    "new-toolbar": { default: false },
    "mail-sender": { values: ["smtp", "api"], default: "smtp" },
  },
  { url: process.env.FLAGS_URL, apiKey: process.env.FLAGS_API_KEY },
);
```

Read a flag where the code decides:

```ts
if (await flags.get("new-dashboard")) return <NewDashboard />;

// With a rule on the server, such as: tenant eq "acme"
const sender = await flags.get("mail-sender", { tenant: tenant.id });
```

The compiler refuses a flag name that is not in the list, a default that is not one of the flag's values, and a comparison with a value the flag cannot have.

In Next.js, read flags in a Server Component, a Route Handler or a Server Action. A page that is rendered at build time has the value of the build. Give such a page `export const dynamic = "force-dynamic"`.

Without `url`, every flag has its default and nothing is requested. This is how tests and local development run.

### Flags in the browser

Read the flag on the server and the browser makes no request at all. This is the normal way. Render what the flag decides, or pass the value to a Client Component as a prop:

```tsx
// app/page.tsx, a Server Component
return <Editor toolbar={await flags.get("new-toolbar")} />;
```

Some code has no server render to get the value from, such as a page that stays open for hours. For that, an app can offer some of its flags at an address of its own. Mark them, and mount the handler:

```ts
// lib/flags.ts
"new-toolbar": { default: false, browser: true },

// app/api/flags/route.ts
import { flags } from "@/lib/flags";

export const GET = flags.browserHandler();
```

`GET /api/flags` then answers `{"new-toolbar":true}`. The handler takes a `Request` and returns a `Response`, so Hono mounts it as well: `app.get("/api/flags", (c) => handler(c.req.raw))`.

- Anybody who can open the address sees the names and values of the flags with `browser: true`. Every other flag stays out of the answer, its name too.
- The flag server's address and key stay on the server. The values come from the app's memory. Only the first request for a context asks the flag server, and each one above the 1,000 contexts under Limits.
- The answer has an ETag of its own, over the browser flags only. A browser sends it back by itself, and the handler answers 304 while nothing changed. A flip of another flag does not show.
- For rules, give the context: `flags.browserHandler(async (request) => ({ tenant: await tenantOf(request) }))`. Take it from the session. A context from the query or the body would let a visitor choose it.

### Options

| Option | Default | Meaning |
|--------|---------|---------|
| `url` | none | Address of the flag server, without `/ofrep/v1` |
| `apiKey` | none | Sent as `X-API-Key` |
| `coldStartMs` | `200` | The longest a request waits for a first value |
| `refreshMs` | `10000` | How often the values in use are read again |
| `log` | `console.warn` | Gets one line when the flag server stops or starts answering, and one for each flag with a wrong value |

Each background read sends the ETag of the last answer, if the flag server gave one. A 304 then means that nothing changed.

`flags.close()` stops the background reads. Call `createFlags` again to start over.

Two calls with the same list, `url` and `apiKey` in one process share one cache, because Next.js loads the file once for each route. The other options of the first call count, and `close()` stops it for both.

## Nakama

A Nakama module is one script without imports, so this part is a TypeScript file you compile with your own. Add it to `tsconfig.json`, before the files that use it. It needs TypeScript 5 and the `nakama-runtime` types.

```json
{
  "compilerOptions": { "target": "es5", "types": ["nakama-runtime"], "outFile": "build/index.js" },
  "files": ["node_modules/@context-kit/feature-flags/dist/nakama/feature-flags.ts", "main.ts"]
}
```

```ts
// main.ts
const flags = FeatureFlags.createFlags({
  "mail-sender": { values: ["smtp", "api"], default: "smtp" },
});

function InitModule(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  initializer: nkruntime.Initializer,
) {
  initializer.registerMatch("feature_flags", featureFlagsMatch);
  initializer.registerRpc("send", rpcSend);
}

function rpcSend(ctx: nkruntime.Context, logger: nkruntime.Logger, nk: nkruntime.Nakama, payload: string): string {
  return flags.get(nk, "mail-sender");
}
```

Both lines are needed: `createFlags` at the top level of the script, and `registerMatch` with the name `feature_flags`. Nakama's requests block the script that makes them, so one empty match of the package's own reads the values every 10 seconds, and every other read is a lookup in `nk.localcache`.

The first `get` after a server start writes `feature flags: the match runs` to the server's log. Without that line the match is not registered, and every flag keeps its default.

The address and key are runtime variables of the server:

```yaml
# local.yml
runtime:
  env:
    - "FLAGS_URL=http://flags.example.com:1031"
    - "FLAGS_API_KEY=..."
```

Use an `https` address when the flag server is not on your own network, because the key is sent with every request.

`createFlags` also takes a function that returns the list, for a list that is complete only once the whole script has loaded. Mark a flag `optional: true` when it may be missing from the flags file, and the log does not mention it.

This part has no contexts, so rules on the server cannot tell one player from another.

## When something fails

| Situation | What the app gets |
|-----------|-------------------|
| The flag server is down when the app starts | The defaults. The first request waits `coldStartMs` at most, the next ones do not wait |
| The flag server goes down later | The last good values, without waiting |
| The answer is not OFREP, or an error | The last good values, or the defaults |
| A flag is missing from the answer | Its last good value, or its default |
| A value is not in the flag's list, or has the wrong type | Its last good value, or its default |
| The flag server is back | New values within `refreshMs` |

`get` never rejects or throws. The last good values are in memory, so a restarted app starts again with the defaults until the flag server answers.

## Limits

- It needs a process that keeps running. Platforms that run a server as short-lived isolates, such as Cloudflare Workers and Shopify Oxygen, have no timers between requests and may forget the values. There, ask the flag server with the platform's own cache in front.
- A context is for a tenant, a region or the like. Do not pass a user or request id. Each different context is one request every `refreshMs` for as long as the app runs, also when it is no longer used, because dropping it would drop its last good values. Above 1,000 contexts new ones are not cached, so each of their reads asks the flag server. The log says so once.
- Flags are on/off or a text. Numbers and objects are not supported.
- There are no percentage rollouts per user, because the targeting key is always the same.

## License

MIT

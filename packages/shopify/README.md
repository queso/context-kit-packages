# @context-kit/shopify

First release pending. After release use https://github.com/queso/context-kit-packages/releases/download/shopify-v<version>/context-kit-shopify-<version>.tgz

A server package for Node 22+ or Bun. It uses Shopify's Node SDK to verify ID tokens and callback signatures, and sends explicit expiring offline grants over HTTPS. Workers need Postgres and the same server configuration as the web app. Each product owns its Shopify registration, authorized tenant mapping, data, jobs and migrations. No Next.js, Stripe or paid plan is required by the package.

## Install in a Context Kit app

Build from the repository root, then install the local tarball from your app.

```sh
bun install --frozen-lockfile
bun --filter @context-kit/shopify build
(cd packages/shopify && bun pm pack --destination /tmp)
# In the consuming project
bun add /tmp/context-kit-shopify-0.1.0.tgz drizzle-orm@^0.45.2 postgres
bun add -d drizzle-kit
```

Re-export the tables in the file your Drizzle config reads, for example `db/schema/postgres.ts`.

```ts
export * from "@context-kit/shopify/schema/postgres";
```

Point Drizzle at your development Postgres database. Run `bunx drizzle-kit generate`, review the new tables and constraints, commit the migration in your app and run `bunx drizzle-kit migrate`. Use an interactive transaction driver such as postgres-js at READ COMMITTED. HTTP-only query drivers won't hold the transaction lock across a refresh.

## Configure a development app

Create a separate app and development store in the Dev Dashboard. Use a stable HTTPS tunnel for the app URL and webhook endpoint. Start with the CLI-generated [app configuration](https://shopify.dev/docs/apps/build/cli-for-apps/app-configuration) and set these fields, replacing the example host and client ID. Keep only the scopes your feature needs.

```toml
client_id = "YOUR_CLIENT_ID"
name = "Context Kit development"
application_url = "https://app.example.com/shopify"
embedded = true

[access_scopes]
scopes = "read_products"
use_legacy_install_flow = false

[auth]
redirect_urls = ["https://app.example.com/api/oauth/shopify/callback"]

[webhooks]
api_version = "2026-10"

[[webhooks.subscriptions]]
topics = ["app/uninstalled", "app/scopes_update"]
uri = "/api/webhooks/shopify"

[[webhooks.subscriptions]]
compliance_topics = ["customers/data_request", "customers/redact", "shop/redact"]
uri = "/api/webhooks/shopify"
```

Enable expiring offline tokens. Configure and enforce the [Admin API IP allowlist](https://shopify.dev/changelog/posts/restrict-admin-api-access-to-your-app-with-an-ip-allowlist) in Settings. Include outbound addresses for web servers, workers, schedulers, development and failover. For dynamic hosts use stable NAT or supported network ranges. Test recent traffic first. A tunnel provides inbound routing only. Investigate HTTP 403 from each runtime before changing scopes. Check [current security requirements](https://shopify.dev/changelog/blog/app-security-updates-new-protections-on-the-way), including network declarations for any storefront features.

Generate a random 32-byte encryption key once per environment (`openssl rand -base64 32`). Store it and the client secret in your secret manager. Back up the key separately. Changing it requires re-encryption or reconnecting each shop. Never expose them in client code, logs or queue data. Put this factory in a shared server module, e.g. `lib/shopify.ts`.

```ts
import { createShopify } from "@context-kit/shopify";
import { drizzle } from "drizzle-orm/postgres-js";

const db = drizzle(process.env.DATABASE_URL!);
export function shopify() {
  return createShopify({
    db,
    clientId: process.env.SHOPIFY_CLIENT_ID!,
    secret: process.env.SHOPIFY_CLIENT_SECRET!,
    key: Buffer.from(process.env.SHOPIFY_KEY_BASE64!, "base64"),
    hostName: "app.example.com",
    apiVersion: "2026-10",
  });
}
```

## Embedded install in Next.js App Router

Run `shopify app dev` against the development app and open the install link from the CLI. Shopify manages scope approval. Serve an App Home at `/shopify` with a per-shop CSP `frame-ancestors https://SHOP.myshopify.com https://admin.shopify.com` using only a validated canonical shop. Load the current [App Bridge](https://shopify.dev/docs/api/app-bridge-library) script in the document head with the public client ID.

```html
<meta name="shopify-api-key" content="YOUR_CLIENT_ID">
<script src="https://cdn.shopify.com/shopifycloud/app-bridge.js"></script>
```

When connecting or reauthorizing, call the route from the embedded UI. Show the outcome and return the merchant to your app. Use a fresh [ID token](https://shopify.dev/docs/apps/build/authentication-authorization/id-tokens) on each authenticated request.

```js
const response = await fetch("/api/shopify/connect", {
  method: "POST",
  headers: { Authorization: "Bearer " + await shopify.idToken() },
});
if (!response.ok) throw Error("Shop connection failed");
```

For the first smoke test set `DEV_SHOP` to the development store's exact lower-case myshopify.com domain and `DEV_TENANT` to your test tenant. This single-store route is for development only. In production replace the constants with an authorized server-side connection intent tied to the signed-in tenant administrator and expected store. Check the verified Shopify user against your linking policy. Never accept an arbitrary tenant or queue payload from the browser.

```ts
// app/api/shopify/connect/route.ts
import { ShopifyError } from "@context-kit/shopify";
import { shopify } from "@/lib/shopify";
export const runtime = "nodejs";

export async function POST(req: Request) {
  const token = /^Bearer (\S+)$/.exec(req.headers.get("authorization") ?? "")?.[1];
  if (!token) return new Response(null, { status: 401 });
  const target = { tenant: process.env.DEV_TENANT!, shop: process.env.DEV_SHOP! };
  try {
    const job = await shopify().embedded(target, token);
    // In production enqueue job server-side. Print only the dev job reference here.
    console.info(JSON.stringify(job));
    return new Response(null, { status: 204 });
  } catch (e) {
    if (e instanceof ShopifyError && e.code === "invalid")
      return new Response(null, { status: 401 });
    throw e;
  }
}
```

Use `await shopify().verifySession(expectedShop, token)` for ordinary UI requests. It returns the shop and Shopify user ID without rotating credentials. Each successful bind checks the returned shop and installation via GraphQL and issues a new generation. Bind only on connection or reauthorization. One client ID and shop stay bound to one tenant. Domain changes, transfers and eventual removal of tenant mappings require deliberate host reconciliation.

The package reserves a pending grant before exchange and disables the previous worker grant. After a successful exchange it commits the replacement encrypted in `shopify_pending_grants` before probing Admin identity. A failed probe leaves that grant available for verification by a separate process. Call `await shopify().resumeBind(authorizedTarget)` from a server-only retry path that rechecks tenant and shop linking authorization. Keep the connection intent independently of the one-time OAuth state, and schedule jobs only after activation. If the pending access token expires, resume can refresh it and commit the rotation before verifying. To abandon an unrecoverable pending grant, read its exact generation under authorized operations, call `discardPendingGrant({ ...authorizedTarget, generation })`, then start fresh authorization.

An exchange and a Postgres commit cannot be atomic. If the response is lost or writing the grant fails after issuance, the durable reservation still blocks the old grant. Check whether `resumeBind` can recover a committed grant. If the reservation is empty (`grant_recovery`), obtain a fresh embedded ID token or start a new standalone OAuth attempt with new state and code. Keep alerting on stalled and unverified grants. A confirmed identity mismatch requires an operator to correct the connection intent before discarding the exact pending grant and reconnecting.

## Read from a worker

Save as `worker.ts` and run `bun worker.ts '<JSON job printed above>'` with the same environment. In production use the trusted queue reference, including the generation at enqueue time. Keep the tenant boundary on your own result writes too.

```ts
import { shopify } from "./lib/shopify";
import type { Job } from "@context-kit/shopify";
const job: Job = JSON.parse(process.argv[2]);
const admin = shopify().client(job);
const missing = await admin.missing(["read_products"]);
if (missing.length) throw Error("Request access to " + missing.join(", "));
const data = await admin.query<{ shop: { id: string }, products: { nodes: {id:string}[] } }>(
  "query Probe { shop { id } products(first: 1) { nodes { id } } }"
);
console.log(data.shop.id, data.products.nodes.length);
```

`missing` reads [currentAppInstallation](https://shopify.dev/docs/api/admin-graphql/latest/queries/currentAppInstallation) each time. `missingScopes(granted, required)` compares a snapshot locally and treats equivalent write access as including read access. The installation table caches the initial and webhook-reported scopes. Always probe the actual operation too. For example, a grant for fulfillment data alone doesn't establish access to the parent [orders](https://shopify.dev/docs/api/admin-graphql/latest/queries/orders) field. Test on an approved store with an order.

```ts
const needed = await admin.missing(["read_orders"]);
if (needed.length) throw Error("Enable order access first");
await admin.query(`query OrderProbe {
  orders(first: 1) { nodes { id fulfillments(first: 1) { id } } }
}`);
```

Top-level GraphQL errors, even with partial data, throw `ShopifyError`. Inspect `errors` for paths and extension codes. Check mutation-specific userErrors yourself. Keep queries server-owned. Never proxy raw browser GraphQL with offline privileges.

Every call reloads the active generation. Schedule `admin.ensureFresh()` for idle installations (daily is sufficient for normal lifetimes). Refresh starts within 60 seconds of access expiry under a per-app, per-shop transaction lock. Both rotated tokens are AES-256-GCM encrypted together and bound to the tenant, shop, app and generation. The [token response](https://shopify.dev/docs/apps/build/authentication-authorization/access-tokens) supplies both lifetimes. Monitor pool pressure and timeouts. A crash between remote rotation and local commit can require reauthorization.

| Error code | Worker action |
| --- | --- |
| temporary | Back off with jitter on timeout, throttling or server failure. Retry safe reads. Reconcile uncertain writes first. |
| undecryptable | Stop work for this installation. Verify the encryption key and the stored credential binding to the app, tenant, shop and generation before resuming. Reconnect if the grant cannot be recovered. |
| malformed | Shopify returned a successful status without a usable JSON object. Stop automatic retries. Check the response path and reconcile any token exchange or mutation before trying again. |
| revoked | Refresh expired or Shopify returned invalid_grant. Credentials cleared, prompt for reauthorization. |
| inactive | Stop stale, disconnected or mismatched work. Wait for server reconciliation before scheduling fresh work for a fenced generation. |
| grant_recovery | After a worker refresh, pause jobs for the affected generation. Check whether the new expiry and encrypted credentials committed. If you cannot confirm the rotation, reconnect the shop before resuming. For a pending bind, follow the recovery procedure above. |
| denied | Check network policy, grant, protected data approval and token validity. A single [HTTP refusal](https://shopify.dev/docs/api/usage/response-codes) doesn't prove revocation. |
| invalid, configuration, graphql | Check inputs, expiring token setup or operation errors before retrying. |

## Webhooks and privacy

Pass the untouched Web Request to the server. Use a dedicated endpoint for the five configured topics. These are classic HTTPS webhooks with [raw-body HMAC](https://shopify.dev/docs/apps/build/webhooks/verify-deliveries). Configure load balancer body limits and prevent request logging. The signature covers the body only. Keep signed bodies private and route by the verified app and matching payload identifiers. Header IDs and trigger times help with retries and ordering, and are not independent proof of origin.

```ts
// app/api/webhooks/shopify/route.ts
import { shopify } from "@/lib/shopify";
export const runtime = "nodejs";

export function POST(request: Request) {
  return shopify().webhook(request);
}
```

Run a separate durable inbox consumer with the same registration and encryption key. Poll `pendingWebhooks()` and call `processWebhook(id, handlers, reconcile)` for each receipt. The receipt ID is package-generated and stable across retries. Cursor through larger backlogs using `pendingWebhooks(100, lastReceipt)`, then start another sweep from the beginning. Isolate per-receipt failures and back off on repeated errors. Webhook ingress commits the encrypted receipt and returns HTTP 200 independently of token locks and handler execution. A lifecycle receipt immediately fences that app and shop while reconciliation is pending. Provision an ingress database pool that token work cannot exhaust.

```ts
import type { Handlers, Reconcile } from "@context-kit/shopify";
// Host-owned transactional outbox with unique IDs.
const handlers: Handlers = {
  async uninstall({ id, job }, tx) {
    await tx.insert(outbox).values({ id: id + "-stop", kind: "stopJobs", job });
  },
  async scopesChanged({ id, job, scopes }, tx) {
    await tx.insert(outbox).values({ id, kind: "recheckOperations", job, scopes });
  },
  async dataRequest(event, tx) {
    await tx.insert(outbox).values({ id: event.id, kind: "exportCustomer", event });
  },
  async redactCustomer(event, tx) {
    await tx.insert(outbox).values({ id: event.id, kind: "deleteCustomer", event });
  },
  async redactShop({ id, boundary }, tx) {
    await tx.insert(outbox).values({ id, kind: "deleteShopGeneration", boundary });
  },
};

// Schedule repeated sweeps with backoff. Pass the host resolver described below.
export async function sweepInbox(reconcile: Reconcile) {
  const app = shopify();
  let cursor: { id: string; receivedAt: Date } | undefined;
  for (;;) {
    const page = await app.pendingWebhooks(100, cursor);
    for (const { id } of page) {
      try {
        await app.processWebhook(id, handlers, reconcile);
      } catch {
        console.error("Shopify receipt failed", id);
      }
    }
    if (page.length < 100) return;
    cursor = page[page.length - 1];
  }
}
```

The host supplies `reconcile` for `app/uninstalled` and `shop/redact`. Classic HMAC signs the body. An unsigned delivery ID, topic or trigger time cannot establish which installation ended. Keep matching shop identifiers and body fingerprints across generations. The resolver receives previous decisions for identical signed content, the current generation, any pending grant reference and historical retirement boundaries. A prior fingerprint is evidence of repetition, and genuine events in different cycles can have the same body.

Implement the resolver against an independent installation history. For example, correlate the signed shop ID and registered app with verified [Partner API uninstall events](https://shopify.dev/docs/api/partner/latest/enums/AppEventTypes) and the host's recorded generation intervals. Return `{ outcome: "retire", generation, cutoff }` for a confirmed end of the current generation, using the independently verified end time. To allow for clock skew, a cutoff up to five seconds ahead of the worker clock leaves the receipt pending for another sweep. A cutoff further ahead is invalid. A confirmed missed uninstall can use that decision on `shop/redact` and queue deletion in the same transaction. For a previously retired generation, return `{ outcome: "redact", generation }` only after confirming that generation is due for deletion. When an event could describe either of two uninstall cycles, reconcile retention separately against authoritative history and deadlines, and defer ambiguous receipts until their disposition is established. Return `ignore` when evidence establishes no action is needed and `defer` when evidence is incomplete. A transient Admin error, an expired access token or an unsigned header alone cannot justify a destructive decision. The package has no Partner API credentials and cannot infer freshness from identical classic bodies. Alert on unresolved receipts and provide an operator reconciliation path.

Alert on `shopify_deliveries` rows with a non-null `processed_at` and a retained `payload`. These receipts are quarantined and excluded from polling. The decision outcome is `undecryptable` if the encrypted body cannot be opened or `invalidDecision` if the resolver requested redaction for an uninstall, referenced a missing retirement boundary, supplied an invalid cutoff, or selected a shop or generation that no longer matches the installation or pending grant. No handler ran. Lifecycle receipts continue to block package access for the shop. Restore the correct key or verify the latest installation history and correct the resolver as needed, then reset `processed_at` and `decision` to NULL together for the affected app and receipt ID to retry. If recovery is impossible, independently reconcile installation state and any outstanding privacy obligations before recording the operator decision and clearing the encrypted payload to lift the fence.

Handlers run in a database transaction. Throw on failure to leave the receipt pending and roll back the host outbox write. Keep these handlers short and move remote effects to the outbox consumer. Stop jobs by generation, fence your own in-flight writes, and invalidate caches. Requests already sent to Shopify may still execute. New package calls and results from a refresh that crosses a pending uninstall are fenced. At activation, `installedAt` records when the grant started and `scopesAt` records when Admin returned the verified scope snapshot. Scope updates use the signed shop GID and payload timestamp as cache hints. Confirm actual grants with `missing` and a real operation probe.

Stamp host data with its app, tenant, shop, generation and creation time when writing it. The deletion worker must use the durable boundary from the job on **every** deletion, for example `WHERE app = :app AND tenant = :tenant AND shop = :shop AND generation = :generation AND created_at <= :cutoff`. Use the signed shop ID to check the host mapping. Never resolve a queued job to the currently installed generation. Apply the same boundary to mirrors, queued copies and external systems. Keep worker effects idempotent. Retirements retain the cutoff across reinstalls, and the package queues each retirement at most once. For historical data without generation attribution or for unknown shops, reconcile against host retention records before deleting. A generation superseded by reauthorization can have its own boundary and must be included in host retention accounting.

The host completes [privacy requests](https://shopify.dev/docs/apps/build/compliance/privacy-law-compliance) and owns their deadlines, including deletion across mirrors, queues, processors and backups. Track deletion independently of webhook delivery. Encrypt and expire customer data in the outbox. The inbox clears its encrypted body after successful processing and retains the minimal receipt, fingerprint and decision for reconciliation. Set a retention policy for that metadata and the tombstones based on applicable obligations and the replay history needed by the resolver.

## ListOnce adoption and rollback

Use [ListOnce's OAuth routes](https://github.com/queso/listonce/tree/main/app/api/oauth/shopify) and [connection model](https://github.com/queso/listonce/blob/main/core/connections.ts) as the bridge for existing standalone stores. For a new embedded registration use managed installation above. Credentials cannot be transferred to a different client ID.

1. Add the tables alongside `shops`, `connections` and `appCredentials`. Keep a host mapping from ListOnce shop ID to the package job reference and app credential ID. Resolve the tenant through the authorized shop and use `shops.platformShopId` as the canonical domain. Keep `webhookPathId` as the server-side lookup for the correct registration and secret.
2. Keep `startShopifyConnect` and its short-lived random state bound to the browser, user, credential and shop. For the standalone [authorization code grant](https://shopify.dev/docs/apps/build/authentication-authorization/access-tokens), use the exact registered redirect URL and request offline access. In `finishShopifyConnect`, read the attempt under the authenticated user, recheck membership, then call the package. The host must atomically compare, expire and consume the matching state exactly once. For example, adapt the existing state helper to return whether a conditional delete affected one row.

```ts
const job = await app.callback(
  { tenant: authorizedTenant.id, shop: attempt.shop.platformShopId },
  new URL(request.url),
  state => consumeOnce({ state, userId, attemptId: attempt.id }),
);
await recordConnectionAndSchedule(attempt.shop.id, job);
```

3. Feature flag per shop. Keep existing `accessTokenEnc`, `refreshTokenEnc`, expiry timestamps, scopes, leases and workers untouched on the legacy path. Opt in new installs first. For existing stores pause legacy refresh and drain workers before an explicit reconnect. Leave untouched stores on the existing client. Never copy ciphertext, redeem a code twice or run two refresh owners. Reconcile job references from the installation table if enqueueing fails after bind.
4. Replace token acquisition in [core/shopify/client.ts](https://github.com/queso/listonce/blob/main/core/shopify/client.ts) with `app.client(job).query(document, variables)`. Keep operation definitions, parsing, bulk polling, throttling and business jobs in ListOnce. Use `ensureFresh` in place of `keepShopifyTokensAlive` for migrated shops. Route lifecycle and privacy through the package, leaving catalog and order topics in the existing handler. Retain the product's connection checks and post-connect scheduling.
5. Ship the rollback adapter before migrating any store. Use a durable per-shop refresh owner in the host database. Consult it in **every** refresh-capable worker, scheduler and request path, including the previous UI build. Drain and disable each legacy owner before exchanging its replacement and switching the mapping to the package. Use a paused owner during cutover, and recheck it after acquiring any legacy lease to stop previously queued workers. Keep the same app registration for existing stores.

### ListOnce rollback runbook

1. Disable new package binds and finish or reconcile any cutover already in progress. Keep lifecycle inbox processing, the outbox consumer, the encryption key and the database migrations deployed.
2. Restore the old UI with the ownership-aware adapter. Leave each untouched store on its current legacy credential and lease. Continue routing each migrated store through its existing package job for reads, refresh and lifecycle handling. Keep queued jobs generation-bound and reject any legacy refresh for a package-owned store.
3. Confirm a read and refresh on both sides, and confirm the old refresh entry point refuses migrated shops. Only then resume the normal schedule. This rollback preserves installed shops and their current grants with the adapter still running. Test this mixed-owner build before rollout.

A full rollback that removes the adapter or returns credential ownership to the original legacy worker requires a separately authorized reconnect. Pause the shop, drain the package worker, obtain a fresh grant through the legacy flow and switch the durable owner before resuming jobs. Keep a plan for the package's existing privacy obligations. Restoring an old database or legacy ciphertext cannot recover a superseded refresh token. The repository exercises the routing contract with fixtures. Deploying and verifying it in ListOnce remains consumer work.

## Optional paid apps

Ship billing separately. Free apps have no Partner API dependency. Keep the Stripe package independent. For paid public apps use [Shopify App Pricing](https://shopify.dev/docs/apps/launch/billing/shopify-app-pricing) for supported models. Configure plans, trials, welcome link and a private test plan in the Partner Dashboard. Open `https://admin.shopify.com/store/:store_handle/charges/:app_handle/pricing_plans` at the top level for merchant selection and approval.

A future adapter would accept the verified installation and a server-only Partner API client. On the welcome link, app open, scheduled reconciliation and before sensitive paid work, query [activeSubscription(appId:, shopId:)](https://shopify.dev/docs/api/partner/latest/active-subscription) with the Partner app GID and verified shop GID. Map current item handles to features. Cache only until a short TTL or the billing boundary, keyed by app, shop and generation. Ignore redirect claims. Deny new paid access on unknown plans or stale verification. Apply pending changes at their effective date and honor paid-through time on scheduled cancellation. Poll Partner subscription events for reconciliation. Stop paid work immediately on uninstall and re-query on reinstall before restoring access. Offer plan selection when no entitlement remains. Evaluate [Manual Pricing](https://shopify.dev/docs/apps/launch/billing) separately for eligible unsupported models.

## Verification and public distribution

From the repo root run `bun --filter @context-kit/shopify test` for PGlite. After building, run `SHOPIFY_TEST_DATABASE_URL=... bun run consumer-check:shopify` against disposable Postgres. This installs the tarball, generates and applies that exact CLI migration using the Drizzle migrator in a random Postgres schema, runs workers against simulated Shopify HTTP and builds a Next.js route. Run `bun run pack-check` after the workspace build.

Still required on a real development store before rollout:

- Install via App Bridge, confirm the shop GID from a separate worker, wait through refresh and verify allowed egress from every runtime. Test the standalone callback separately with its registered app.
- Change scopes, exercise protected operations with representative data, replay signed deliveries and verify actual cancellation, exports and deletion. Uninstall, reinstall and prove old jobs cannot run. Test paid plans only when adopting billing.
- For unrelated merchants choose [public distribution](https://shopify.dev/docs/apps/launch/distribution). Complete [App Store review](https://shopify.dev/docs/apps/launch/shopify-app-store/app-store-requirements), including embedded UX, immediate install and reinstall authentication, least-privilege justification, [protected customer data approval](https://shopify.dev/docs/apps/launch/protected-customer-data), privacy policy, support, pricing disclosure, listing, demo and reviewer access. Verify the deployed configuration and compliance subscriptions. Each host owns its security, retention, review and API version upgrades.

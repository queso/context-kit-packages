import "@shopify/shopify-api/adapters/node";
import { shopifyApi, ApiVersion, LogSeverity } from "@shopify/shopify-api";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { PgDatabase } from "drizzle-orm/pg-core";
import { installations as table } from "./schema/postgres";
import {
  type Config,
  ShopifyError,
  transport,
  validate,
  vault,
} from "./transport";
import { receive, type Handlers } from "./webhooks";

export { ShopifyError };
export type { Handlers };
export type Target = { tenant: string; shop: string };
export type Job = Target & { generation: string };
export type Transaction = Parameters<
  Parameters<PgDatabase<any, any>["transaction"]>[0]
>[0];
export type Installation = typeof table.$inferSelect;

type Identity = {
  shop: { id: string; myshopifyDomain: string };
  currentAppInstallation: { id: string; accessScopes: { handle: string }[] };
};
const identity = `query ContextKitInstallation {
  shop { id myshopifyDomain }
  currentAppInstallation { id accessScopes { handle } }
}`;

export function missingScopes(granted: string[], required: string[]) {
  return required.filter(
    (scope) =>
      !granted.includes(scope) &&
      !(
        scope.startsWith("read_") && granted.includes("write_" + scope.slice(5))
      ),
  );
}

export function createShopify(
  config: Config & { db: PgDatabase<any, any>; hostName: string },
) {
  config = { ...config };
  const { db, clientId: app, secret, key } = config;
  if (
    !app ||
    !secret ||
    key.length !== 32 ||
    !/^\d{4}-(01|04|07|10)$/.test(config.apiVersion)
  )
    throw new ShopifyError("configuration");
  const sdk = shopifyApi({
    apiKey: app,
    apiSecretKey: secret,
    hostName: config.hostName,
    apiVersion: config.apiVersion as ApiVersion,
    isEmbeddedApp: true,
    logger: { level: LogSeverity.Error },
  });
  const where = (shop: string) => and(eq(table.app, app), eq(table.shop, shop));
  function locked<T>(
    shop: string,
    fn: (tx: Transaction, row?: Installation) => Promise<T>,
  ) {
    validate(shop);
    return db.transaction(async (tx) => {
      // Also serialize the first bind, when there is no row to lock yet.
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify([app, shop])}, 0))`,
      );
      const [row] = await tx.select().from(table).where(where(shop));
      return fn(tx, row);
    });
  }
  function credentials({ tenant, shop, generation }: Job) {
    return vault(key, JSON.stringify([app, tenant, shop, generation]));
  }
  async function bind(
    { tenant, shop }: Target,
    grant: Record<string, string>,
  ): Promise<Job> {
    if (!tenant) throw new ShopifyError("invalid");
    return locked(shop, async (tx, row) => {
      if (row && row.tenant !== tenant) throw new ShopifyError("inactive");
      const api = transport(config, shop);
      const installedAt = new Date();
      const { tokens, ...expiry } = await api.token(grant);
      const { shop: store, currentAppInstallation: install } =
        await api.query<Identity>(tokens.access, identity);
      if (
        store.myshopifyDomain !== shop ||
        !/^gid:\/\/shopify\/Shop\/\d+$/.test(store.id) ||
        !install.id ||
        (row && row.shopId !== store.id)
      )
        throw new ShopifyError("invalid");
      const job = { tenant, shop, generation: randomUUID() };
      const data: Installation = {
        ...job,
        app,
        ...expiry,
        installedAt,
        scopesAt: installedAt,
        status: "active",
        shopId: store.id,
        installationId: install.id,
        scopes: install.accessScopes.map((s) => s.handle),
        credentials: credentials(job).seal(tokens),
      };
      await tx
        .insert(table)
        .values(data)
        .onConflictDoUpdate({ target: [table.app, table.shop], set: data });
      return job;
    });
  }

  async function access(job: Job) {
    const { shop, tenant, generation } = job;
    const token = await locked(shop, async (tx, row) => {
      if (
        !row ||
        row.tenant !== tenant ||
        row.generation !== generation ||
        row.status !== "active" ||
        !row.credentials
      )
        throw new ShopifyError("inactive");
      const box = credentials(job);
      const current = box.open(row.credentials);
      if (row.expires.getTime() > Date.now() + 60000) return current.access;
      try {
        if (row.refreshExpires.getTime() <= Date.now())
          throw new ShopifyError("revoked");
        const { tokens, ...expiry } = await transport(config, shop).token({
          grant_type: "refresh_token",
          refresh_token: current.refresh,
        });
        await tx
          .update(table)
          .set({ ...expiry, credentials: box.seal(tokens) })
          .where(where(shop));
        return tokens.access;
      } catch (e) {
        if (!(e instanceof ShopifyError && e.code === "revoked")) throw e;
        await tx
          .update(table)
          .set({ status: "reauthorize", credentials: null })
          .where(where(shop));
        return null; // commit before notifying the caller
      }
    });
    if (!token) throw new ShopifyError("revoked");
    return token;
  }

  async function verifySession(shop: string, jwt: string) {
    validate(shop);
    if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(jwt))
      throw new ShopifyError("invalid");
    const claims = await sdk.session.decodeSessionToken(jwt).catch(() => null);
    const now = Date.now() / 1000;
    if (
      !claims ||
      claims.dest !== `https://${shop}` ||
      claims.iss !== claims.dest + "/admin" ||
      !(claims.exp > now && claims.nbf <= now) ||
      !claims.sub
    )
      throw new ShopifyError("invalid");
    return { shop, userId: claims.sub };
  }

  return {
    verifySession,
    async embedded({ tenant, shop }: Target, jwt: string) {
      await verifySession(shop, jwt);
      return bind(
        { tenant, shop },
        {
          grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
          subject_token: jwt,
          subject_token_type: "urn:ietf:params:oauth:token-type:id_token",
          requested_token_type:
            "urn:shopify:params:oauth:token-type:offline-access-token",
          expiring: "1",
        },
      );
    },
    async callback(
      { tenant, shop }: Target,
      url: URL,
      consumeState: (state: string) => Promise<boolean>,
    ) {
      const q = url.searchParams;
      const code = q.get("code"),
        state = q.get("state");
      if (
        !code ||
        !state ||
        q.get("shop") !== shop ||
        new Set(q.keys()).size !== q.size ||
        !(await sdk.utils.validateHmac(q).catch(() => false)) ||
        !(await consumeState(state))
      )
        throw new ShopifyError("invalid");
      return bind({ tenant, shop }, { code, expiring: "1" });
    },
    client(job: Job) {
      const ref = { ...job };
      const api = transport(config, ref.shop);
      return {
        async ensureFresh() {
          await access(ref);
        },
        async query<T>(query: string, variables?: Record<string, unknown>) {
          return api.query<T>(await access(ref), query, variables);
        },
        async missing(required: string[]) {
          const result = await this.query<Identity>(identity);
          return missingScopes(
            result.currentAppInstallation.accessScopes.map((s) => s.handle),
            required,
          );
        },
      };
    },
    webhook(request: Request, handlers: Handlers) {
      return receive(
        request,
        secret,
        (shop, fn) => locked(shop, (tx, row) => fn(tx, app, where(shop)!, row)),
        handlers,
      );
    },
  };
}

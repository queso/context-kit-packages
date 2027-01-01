import "@shopify/shopify-api/adapters/node";
import { shopifyApi, ApiVersion, LogSeverity } from "@shopify/shopify-api";
import { randomUUID } from "node:crypto";
import { and, eq, notExists, sql } from "drizzle-orm";
import type { PgDatabase } from "drizzle-orm/pg-core";
import {
  installations as table,
  pendingGrants,
  retirements,
} from "./schema/postgres";
import {
  type Config,
  ShopifyError,
  transport,
  validate,
  vault,
} from "./transport";
import { openFence, webhookInbox } from "./webhooks";

export { ShopifyError };
export type { Handlers, Reconcile, Redaction } from "./webhooks";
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
  async function lockedGrant<T>(
    shop: string,
    fn: (
      tx: Transaction,
      row: Installation | undefined,
      issue: ReturnType<typeof transport>["token"],
    ) => Promise<T>,
  ) {
    let issued = false;
    try {
      return await locked(shop, (tx, row) =>
        fn(tx, row, async (grant) => {
          const result = await transport(config, shop).token(grant);
          issued = true;
          return result;
        }),
      );
    } catch (error) {
      // Shopify can invalidate the old grant before our update or commit fails.
      if (issued) throw new ShopifyError("grant_recovery");
      throw error;
    }
  }
  function credentials({ tenant, shop, generation }: Job) {
    return vault(key, JSON.stringify([app, tenant, shop, generation]));
  }
  const pendingWhere = (shop: string) =>
    and(eq(pendingGrants.app, app), eq(pendingGrants.shop, shop));
  const inbox = webhookInbox(db, app, secret, key, locked);

  async function checkFence(database: PgDatabase<any, any>, shop: string) {
    if ((await openFence(database, app, shop)).length)
      throw new ShopifyError("inactive");
  }

  async function resumeBind(
    { tenant, shop }: Target,
    generation?: string,
  ): Promise<Job> {
    const job = await lockedGrant(shop, async (tx, row, issue) => {
      await checkFence(tx, shop);
      const [pending] = await tx
        .select()
        .from(pendingGrants)
        .where(pendingWhere(shop));
      if (
        !pending ||
        pending.tenant !== tenant ||
        (generation && pending.generation !== generation)
      ) {
        if (
          generation &&
          row?.generation === generation &&
          row.tenant === tenant &&
          row.status === "active"
        )
          return { tenant, shop, generation };
        throw new ShopifyError("inactive");
      }
      if (!pending.credentials || !pending.expires || !pending.refreshExpires)
        throw new ShopifyError("grant_recovery");

      const job = { tenant, shop, generation: pending.generation };
      if (pending.expires <= new Date()) {
        if (pending.refreshExpires <= new Date())
          throw new ShopifyError("revoked");
        const box = credentials(job);
        const { tokens, ...expiry } = await issue({
          grant_type: "refresh_token",
          refresh_token: box.open(pending.credentials).refresh,
        });
        await tx
          .update(pendingGrants)
          .set({ ...expiry, credentials: box.seal(tokens) })
          .where(pendingWhere(shop));
      }
      return job;
    });

    const active = await locked(shop, async (tx, row) => {
      await checkFence(tx, shop);
      const [pending] = await tx
        .select()
        .from(pendingGrants)
        .where(pendingWhere(shop));
      if (!pending || pending.generation !== job.generation) {
        if (
          row?.generation === job.generation &&
          row.tenant === tenant &&
          row.status === "active"
        )
          return job;
        throw new ShopifyError("inactive");
      }
      if (!pending.credentials || !pending.expires || !pending.refreshExpires)
        throw new ShopifyError("grant_recovery");

      const { shop: store, currentAppInstallation: install } = await transport(
        config,
        shop,
      ).query<Identity>(
        credentials(job).open(pending.credentials).access,
        identity,
      );
      if (
        store?.myshopifyDomain !== shop ||
        !/^gid:\/\/shopify\/Shop\/\d+$/.test(store.id) ||
        !/^gid:\/\/shopify\/AppInstallation\/\d+$/.test(install?.id) ||
        (row && (row.shopId !== store.id || row.tenant !== tenant))
      )
        throw new ShopifyError("invalid");
      const scopesAt = new Date();
      await checkFence(tx, shop);
      const installedAt = pending.startedAt;
      const data: Installation = {
        ...job,
        app,
        installedAt,
        scopesAt,
        expires: pending.expires,
        refreshExpires: pending.refreshExpires,
        status: "active",
        shopId: store.id,
        installationId: install.id,
        scopes: install.accessScopes.map((s) => s.handle),
        credentials: pending.credentials,
      };
      if (row && row.status !== "uninstalled") {
        await tx
          .insert(retirements)
          .values({
            app,
            shop,
            shopId: row.shopId,
            tenant,
            generation: row.generation,
            cutoff: installedAt,
          })
          .onConflictDoNothing();
      }
      await tx
        .insert(table)
        .values(data)
        .onConflictDoUpdate({ target: [table.app, table.shop], set: data });
      await tx.delete(pendingGrants).where(pendingWhere(shop));
      return job;
    });
    await checkFence(db, shop);
    return active;
  }

  async function bind(
    { tenant, shop }: Target,
    grant: Record<string, string>,
  ): Promise<Job> {
    if (!tenant) throw new ShopifyError("invalid");
    const generation = randomUUID();
    const attempt = await locked(shop, async (tx, row) => {
      await checkFence(tx, shop);
      const [pending] = await tx
        .select()
        .from(pendingGrants)
        .where(pendingWhere(shop));
      if (
        (row && row.tenant !== tenant) ||
        (pending && pending.tenant !== tenant)
      )
        throw new ShopifyError("inactive");
      if (pending?.credentials)
        return { generation: pending.generation, exchange: false };

      // Commit this fence before exchange. Shopify may supersede the old grant
      // even if the response or the subsequent database commit is lost.
      const reservation = {
        app,
        tenant,
        shop,
        generation,
        startedAt: new Date(),
        credentials: null,
      };
      await tx
        .insert(pendingGrants)
        .values(reservation)
        .onConflictDoUpdate({
          target: [pendingGrants.app, pendingGrants.shop],
          set: reservation,
        });
      if (row?.status === "active")
        await tx
          .update(table)
          .set({ status: "reauthorize", credentials: null })
          .where(where(shop));
      return { generation, exchange: true };
    });
    if (attempt.exchange) {
      await lockedGrant(shop, async (tx, _row, issue) => {
        await checkFence(tx, shop);
        const [pending] = await tx
          .select()
          .from(pendingGrants)
          .where(pendingWhere(shop));
        if (pending?.generation !== generation)
          throw new ShopifyError("inactive");
        const { tokens, ...expiry } = await issue(grant);
        await tx
          .update(pendingGrants)
          .set({
            ...expiry,
            credentials: credentials({ tenant, shop, generation }).seal(tokens),
          })
          .where(pendingWhere(shop));
      });
    }
    return resumeBind({ tenant, shop }, attempt.generation);
  }

  function activeWhere({ shop, tenant, generation }: Job) {
    return and(
      where(shop),
      eq(table.tenant, tenant),
      eq(table.generation, generation),
      eq(table.status, "active"),
      notExists(openFence(db, app, shop)),
    );
  }

  async function checkActive(job: Job) {
    const [row] = await db
      .select({ generation: table.generation })
      .from(table)
      .where(activeWhere(job));
    if (!row) throw new ShopifyError("inactive");
  }

  const fresh = (expires: Date) => expires.getTime() > Date.now() + 60000;

  async function access(job: Job) {
    const { shop, tenant, generation } = job;
    const [grant] = await db
      .select({ credentials: table.credentials, expires: table.expires })
      .from(table)
      .where(activeWhere(job));
    if (!grant?.credentials) throw new ShopifyError("inactive");
    const box = credentials(job);
    if (fresh(grant.expires)) return box.open(grant.credentials).access;

    // Another worker may have rotated the grant while we waited for the lock.
    const token = await lockedGrant(shop, async (tx, row, issue) => {
      await checkFence(tx, shop);
      if (
        !row ||
        row.tenant !== tenant ||
        row.generation !== generation ||
        row.status !== "active" ||
        !row.credentials
      )
        throw new ShopifyError("inactive");
      const current = box.open(row.credentials);
      if (fresh(row.expires)) return current.access;
      try {
        if (row.refreshExpires.getTime() <= Date.now())
          throw new ShopifyError("revoked");
        const { tokens, ...expiry } = await issue({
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
    if (!token) {
      await checkFence(db, shop);
      throw new ShopifyError("revoked");
    }
    await checkActive(job);
    return token;
  }

  async function verifySession(shop: string, jwt: string) {
    validate(shop);
    if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(jwt))
      throw new ShopifyError("invalid");
    // Shopify SDK decodeSessionToken verifies the HS256 signature and audience.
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
    resumeBind: (target: Target) => resumeBind(target),
    async discardPendingGrant({ tenant, shop, generation }: Job) {
      return locked(shop, async (tx) => {
        const removed = await tx
          .delete(pendingGrants)
          .where(
            and(
              pendingWhere(shop),
              eq(pendingGrants.tenant, tenant),
              eq(pendingGrants.generation, generation),
            ),
          )
          .returning({ generation: pendingGrants.generation });
        return removed.length === 1;
      });
    },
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
      async function query<T>(document: string, variables?: Record<string, unknown>) {
        const result = await api.query<T>(await access(ref), document, variables);
        await checkActive(ref);
        return result;
      }
      return {
        async ensureFresh() {
          await access(ref);
        },
        query,
        async missing(required: string[]) {
          const result = await query<Identity>(identity);
          return missingScopes(
            result.currentAppInstallation.accessScopes.map((s) => s.handle),
            required,
          );
        },
      };
    },
    webhook: inbox.receive,
    pendingWebhooks: inbox.pending,
    processWebhook: inbox.process,
  };
}

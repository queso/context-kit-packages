import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { drizzle as postgresDb } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { and, eq, lte, sql } from "drizzle-orm";
import { pgTable, text, timestamp } from "drizzle-orm/pg-core";
import postgres from "postgres";
import { generateDrizzleJson, generateMigration } from "drizzle-kit/api";
import {
  createShopify,
  type Handlers,
  type Reconcile,
  type Redaction,
} from "./index";
import * as schema from "./schema/postgres";

const uri = process.env.SHOPIFY_TEST_DATABASE_URL;
const namespace = "test_" + randomBytes(8).toString("hex");
const pg = uri && postgres(uri, { connection: { search_path: namespace } });
const db = pg ? postgresDb(pg) : drizzle(new PGlite());
beforeAll(async () => {
  if (pg) await pg`create schema ${pg(namespace)}`;
  const migrationsFolder = process.env.SHOPIFY_TEST_MIGRATIONS;
  if (migrationsFolder) {
    if (!pg) throw Error("Generated migration test requires Postgres");
    await migrate(postgresDb(pg), {
      migrationsFolder,
      migrationsSchema: namespace,
    });
    return;
  }
  const migration = await generateMigration(
    generateDrizzleJson({}),
    generateDrizzleJson(schema),
  );
  for (const statement of migration) await db.execute(sql.raw(statement));
}, 20000);
afterAll(async () => {
  if (pg) {
    await pg`drop schema ${pg(namespace)} cascade`;
    await pg.end();
  }
});

const secret = "test-secret";
const clientId = "app";
const now = () => Math.floor(Date.now() / 1000);
function jwt(shop: string, overrides = {}, signingKey = secret) {
  const dest = "https://" + shop;
  const encoded = [
    { alg: "HS256", typ: "JWT" },
    {
      dest,
      iss: dest + "/admin",
      aud: clientId,
      sub: "123",
      iat: now(),
      nbf: now() - 1,
      exp: now() + 60,
      ...overrides,
    },
  ]
    .map((v) => Buffer.from(JSON.stringify(v)).toString("base64url"))
    .join(".");
  return (
    encoded +
    "." +
    createHmac("sha256", signingKey).update(encoded).digest("base64url")
  );
}

function fixture(name: string, key = randomBytes(32)) {
  const target = { tenant: name, shop: name + ".myshopify.com" };
  const id = Math.floor(Math.random() * 100000000);
  const shopId = "gid://shopify/Shop/" + id;
  const installationId = "gid://shopify/AppInstallation/" + id;
  let tokenVersion = 0;
  const state = {
    refreshes: 0,
    failure: 0,
    calls: 0,
    grants: ["write_products"],
    wrongShop: false,
    grantsIssued: 0,
    identityTimeout: false,
    beforeRefresh: undefined as (() => Promise<void>) | undefined,
  };
  const config = {
    db,
    clientId,
    secret,
    key,
    hostName: "app.example",
    apiVersion: "2026-10",
    fetch: (async (input: string, init: RequestInit) => {
      state.calls++;
      expect(new URL(input).hostname).toBe(target.shop);
      const body = JSON.parse(String(init.body));
      if (input.endsWith("/oauth/access_token")) {
        if (body.grant_type === "refresh_token") {
          expect(body.refresh_token).toBe(`refresh-${name}-${tokenVersion}`);
          state.refreshes++;
          await state.beforeRefresh?.();
          await Bun.sleep(15);
          if (state.failure)
            return Response.json(
              { error: "invalid_grant" },
              { status: state.failure },
            );
        } else {
          expect(body.expiring).toBe("1");
          expect(body.code || body.subject_token).toBeTruthy();
          state.grantsIssued++;
        }
        tokenVersion++;
        return Response.json({
          access_token: `access-${name}-${tokenVersion}`,
          refresh_token: `refresh-${name}-${tokenVersion}`,
          expires_in: body.refresh_token ? 3600 : 10,
          refresh_token_expires_in: 86400,
          scope: "read_orders",
        });
      }
      if (state.identityTimeout)
        throw new DOMException("timeout", "TimeoutError");
      expect(new Headers(init.headers).get("X-Shopify-Access-Token")).toBe(
        `access-${name}-${tokenVersion}`,
      );
      if (body.query.includes("orders"))
        return Response.json({
          data: { orders: null },
          errors: [
            { message: "denied", extensions: { code: "ACCESS_DENIED" } },
          ],
        });
      return Response.json({
        data: {
          shop: {
            id: shopId,
            myshopifyDomain: state.wrongShop ? "bad" : target.shop,
          },
          currentAppInstallation: {
            id: installationId,
            accessScopes: state.grants.map((handle) => ({ handle })),
          },
        },
      });
    }) as typeof fetch,
  };
  const app = createShopify(config);
  const install = () => app.embedded(target, jwt(target.shop));
  const read = async () =>
    (
      await db
        .select()
        .from(schema.installations)
        .where(eq(schema.installations.shop, target.shop))
    )[0];
  const seen: string[] = [];
  const boundaries: Redaction[] = [];
  const handlers: Handlers = {
    async uninstall() {
      seen.push("stop");
    },
    async scopesChanged() {
      seen.push("scopes");
    },
    async dataRequest() {
      seen.push("export");
    },
    async redactCustomer() {
      seen.push("customer");
    },
    async redactShop({ boundary }) {
      boundaries.push(boundary);
      seen.push("shop");
    },
  };
  function send(
    topic: string,
    data: object,
    delivery: string = randomUUID(),
    time = new Date(Date.now() + 1000),
    bad = false,
    receiver = app,
  ) {
    const body = JSON.stringify(data, null, 2);
    return receiver.webhook(
      new Request("https://app.example/hook", {
        method: "POST",
        body: bad ? body + " " : body,
        headers: {
          "X-Shopify-Topic": topic,
          "X-Shopify-Webhook-Id": delivery,
          "X-Shopify-Shop-Domain": target.shop,
          "X-Shopify-Triggered-At": time.toISOString(),
          "X-Shopify-Hmac-Sha256": createHmac("sha256", secret)
            .update(body)
            .digest("base64"),
        },
      }),
    );
  }
  return {
    app,
    config,
    target,
    install,
    state,
    read,
    send,
    handlers,
    seen,
    boundaries,
    id,
    shopId,
    installationId,
  };
}

test("verifySession rejects a valid-looking session signed with a different key", async () => {
  const { app, target } = fixture("signature");
  const { shop } = target;
  expect(await app.verifySession(shop, jwt(shop))).toEqual({ shop, userId: "123" });
  await expect(
    app.verifySession(shop, jwt(shop, {}, "wrong-key")),
  ).rejects.toMatchObject({ code: "invalid" });
});

test("session, origin and verified Admin identity must agree before binding", async () => {
  const { target, app, state, read, install } = fixture("claims");
  for (const token of [
    "bad",
    jwt(target.shop) + "x",
    jwt("other.myshopify.com"),
    jwt(target.shop, { exp: now() - 1 }),
    jwt(target.shop, { iss: "bad" }),
    jwt(target.shop, { aud: "wrong" }),
    jwt(target.shop, { nbf: now() + 1 }),
  ]) {
    await expect(app.embedded(target, token)).rejects.toMatchObject({
      code: "invalid",
    });
  }
  expect(state.calls).toBe(0);
  state.wrongShop = true;
  await expect(install()).rejects.toMatchObject({ code: "invalid" });
  expect(await read()).toBeUndefined();
});
test("standalone callback verifies HMAC, expected shop and one-time user state", async () => {
  const { target, app, state } = fixture("oauth");
  const q = `code=abc&shop=${target.shop}&state=nonce&timestamp=${now()}`;
  const url = new URL(
    "https://app.example/callback?" +
      q +
      "&hmac=" +
      createHmac("sha256", secret).update(q).digest("hex"),
  );
  let consumed = false;
  async function consume(s: string) {
    if (consumed || s !== "nonce") return false;
    return (consumed = true);
  }
  for (const bad of [
    new URL(url + "&code=evil"),
    new URL(url.href.replace("abc", "bad")),
  ])
    await expect(app.callback(target, bad, consume)).rejects.toMatchObject({
      code: "invalid",
    });
  await expect(
    app.callback({ ...target, shop: "other.myshopify.com" }, url, consume),
  ).rejects.toMatchObject({ code: "invalid" });
  expect(consumed).toBeFalse();
  expect(state.calls).toBe(0);
  await app.callback(target, url, consume);
  await expect(app.callback(target, url, consume)).rejects.toMatchObject({
    code: "invalid",
  });
});
test("fresh worker queries skip transactions and respect pending lifecycle receipts", async () => {
  const f = fixture("fresh");
  const job = await f.install();
  await f.app.client(job).ensureFresh();
  const readOnly = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "transaction") throw Error("unexpected transaction");
      return Reflect.get(target, prop, receiver);
    },
  });
  const client = createShopify({ ...f.config, db: readOnly }).client(job);
  expect(await client.query("{shop{id}}")).toMatchObject({ shop: { id: f.shopId } });
  await f.send("app/uninstalled", { id: f.id, myshopify_domain: job.shop });
  const calls = f.state.calls;
  await expect(client.query("{shop{id}}")).rejects.toMatchObject({ code: "inactive" });
  expect(f.state.calls).toBe(calls);
  await drain(f, retire(job.generation));
});

test("workers use the replacement access and refresh tokens across rotations", async () => {
  const f = fixture("rotation");
  const job = await f.install();
  const sent: string[] = [];
  const worker = () => createShopify({
    ...f.config,
    fetch: async (url, init) => {
      sent.push(JSON.parse(String(init.body)).refresh_token ??
        new Headers(init.headers).get("X-Shopify-Access-Token"));
      return f.config.fetch(url, init);
    },
  }).client(job);
  await worker().query("{shop{id}}");
  await db.update(schema.installations)
    .set({ expires: new Date(0) })
    .where(eq(schema.installations.shop, job.shop));
  await worker().query("{shop{id}}");
  expect(sent).toEqual([
    "refresh-rotation-1", "access-rotation-2",
    "refresh-rotation-2", "access-rotation-3",
  ]);
});

test("two tenants, encrypted tokens, workers serialize refresh and check live grants", async () => {
  const a = fixture("alpha"),
    b = fixture("beta");
  const job = await a.install(),
    other = await b.install();
  expect((await a.read()).credentials).not.toContain("access-alpha");
  await expect(
    a.app.embedded({ ...a.target, tenant: "beta" }, jwt(job.shop)),
  ).rejects.toMatchObject({ code: "inactive" });
  for (const forged of [
    { ...job, tenant: "beta" },
    { ...job, shop: other.shop },
    { ...other, tenant: job.tenant },
  ])
    await expect(
      a.app.client(forged).query("{shop{id}}"),
    ).rejects.toMatchObject({ code: "inactive" });
  await Promise.all(
    Array.from({ length: 6 }, () =>
      createShopify(a.config).client(job).ensureFresh(),
    ),
  );
  expect(a.state.refreshes).toBe(1);
  expect(b.state.refreshes).toBe(0);
  expect(await b.app.client(other).query("{shop{id}}")).toMatchObject({
    shop: { id: b.shopId },
  });
  a.state.grants = ["write_products", "read_fulfillments"];
  const { missing } = a.app.client(job);
  expect(
    await missing(["read_products", "read_orders", "read_fulfillments"]),
  ).toEqual(["read_orders"]);
  await expect(
    a.app.client(job).query("{orders(first:1){nodes{id}}}"),
  ).rejects.toMatchObject({ code: "denied" });
});
test("malformed successful OAuth responses require investigation", async () => {
  const f = fixture("malformed-token");
  for (const body of [null, "<html>", "null", "[]"]) {
    const app = createShopify({
      ...f.config,
      fetch: async () => new Response(body),
    });
    await expect(
      app.embedded(f.target, jwt(f.target.shop)),
    ).rejects.toMatchObject({ code: "malformed" });
  }
  expect(await f.read()).toBeUndefined();
});

test("GraphQL preserves HTTP errors and separates malformed successes from retries", async () => {
  const f = fixture("malformed-graphql");
  const job = await f.install();
  await f.app.client(job).ensureFresh();
  for (const [status, code] of [
    [503, "temporary"],
    [429, "temporary"],
    [400, "invalid"],
    [403, "denied"],
    [204, "malformed"],
    [200, "malformed"],
  ] as const) {
    const app = createShopify({
      ...f.config,
      fetch: async () =>
        new Response(status === 204 ? null : "not JSON", { status }),
    });
    await expect(app.client(job).query("{shop{id}}")).rejects.toMatchObject({
      code,
    });
  }
  const interrupted = createShopify({
    ...f.config,
    fetch: async () =>
      new Response(new ReadableStream({
        start(controller) {
          controller.error(new DOMException("timeout", "TimeoutError"));
        },
      })),
  });
  await expect(
    interrupted.client(job).query("{shop{id}}"),
  ).rejects.toMatchObject({ code: "temporary" });
});

test("GraphQL server errors are temporary unless access is denied", async () => {
  const f = fixture("graphql-errors");
  const job = await f.install();
  await f.app.client(job).ensureFresh();
  for (const [codes, expected] of [
    [["INTERNAL_SERVER_ERROR"], "temporary"],
    [["THROTTLED"], "temporary"],
    [["INTERNAL_SERVER_ERROR", "ACCESS_DENIED"], "denied"],
    [["GRAPHQL_VALIDATION_FAILED"], "graphql"],
  ] as const) {
    const errors = codes.map((code) => ({ message: code, extensions: { code } }));
    const app = createShopify({
      ...f.config,
      fetch: async () => Response.json({ errors }),
    });
    await expect(app.client(job).query("{shop{id}}")).rejects.toMatchObject({
      code: expected,
      errors,
    });
  }
});

test("temporary and network policy failures preserve the grant, invalid_grant commits reauthorization", async () => {
  const f = fixture("refresh");
  const client = f.app.client(await f.install());
  for (const failure of [503, 429, 403, 401]) {
    f.state.failure = failure;
    await expect(client.ensureFresh()).rejects.toMatchObject({
      code:
        failure === 401 ? "revoked" : failure === 403 ? "denied" : "temporary",
    });
    expect((await f.read()).status).toBe(
      failure === 401 ? "reauthorize" : "active",
    );
  }
  expect((await f.read()).credentials).toBeNull();
  await expect(client.ensureFresh()).rejects.toMatchObject({
    code: "inactive",
  });
});
const ignore: Reconcile = async () => ({ outcome: "ignore" });
function retire(generation: string): Reconcile {
  return async () => ({ outcome: "retire", generation, cutoff: new Date() });
}
function redact(generation: string): Reconcile {
  return async () => ({ outcome: "redact", generation });
}
async function drain(f: ReturnType<typeof fixture>, reconcile = ignore) {
  const pending = await f.app.pendingWebhooks();
  const receipts = await db
    .select({ id: schema.deliveries.id })
    .from(schema.deliveries)
    .where(eq(schema.deliveries.shop, f.target.shop));
  const ids = new Set(receipts.map(({ id }) => id));
  for (const { id } of pending)
    if (ids.has(id)) await f.app.processWebhook(id, f.handlers, reconcile);
}

test("durable receipts, signed scopes, retryable outbox and replay across reinstall", async () => {
  const f = fixture("events");
  const old = await f.install();
  const payload = { id: f.id, myshopify_domain: f.target.shop };
  const topic = "app/uninstalled";
  expect((await f.send(topic, payload, "bad", undefined, true)).status).toBe(
    401,
  );
  for (const shop_id of [undefined, f.id]) {
    const response = await f.send("app/scopes_update", {
      shop_id,
      current: ["write_orders"],
      updated_at: new Date().toISOString(),
    });
    expect(response.status).toBe(401);
  }
  await f.send("app/scopes_update", {
    shop_id: f.shopId,
    current: ["read_orders"],
    updated_at: new Date(Date.now() + 500).toISOString(),
  });
  await drain(f);
  expect((await f.read()).scopes).toEqual(["read_orders"]);

  expect((await f.send(topic, payload, "retry")).status).toBe(200);
  expect((await f.send(topic, payload, "retry")).status).toBe(200);
  expect(await f.app.pendingWebhooks()).toHaveLength(1);
  const stop = f.handlers.uninstall;
  f.handlers.uninstall = async () => {
    throw Error("queue down");
  };
  await expect(drain(f, retire(old.generation))).rejects.toThrow("queue down");
  expect((await f.read()).status).toBe("active");
  await expect(f.app.client(old).ensureFresh()).rejects.toMatchObject({
    code: "inactive",
  });
  f.handlers.uninstall = stop;
  await drain(f, retire(old.generation));
  expect((await f.read()).credentials).toBeNull();

  const next = await f.install();
  await f.send(topic, payload, "new-headers", new Date(Date.now() + 20_000));
  await drain(f, async ({ current, previous }) => {
    expect(current?.generation).toBe(next.generation);
    expect(previous).toContainEqual({
      outcome: "retire",
      generation: old.generation,
    });
    return { outcome: "ignore" }; // independently established the current install is live
  });
  await expect(f.app.client(old).ensureFresh()).rejects.toMatchObject({
    code: "inactive",
  });
  await f.app.client(next).ensureFresh();

  // Identical signed content can accompany a real later uninstall.
  await f.send(topic, payload, "legitimate-second-cycle");
  await drain(f, retire(next.generation));
  expect((await f.read()).status).toBe("uninstalled");

  const privacy = { shop_id: f.id, shop_domain: f.target.shop };
  await f.send("customers/data_request", {
    ...privacy,
    customer: { id: 2 },
    data_request: { id: 3 },
  });
  await f.send("customers/redact", {
    ...privacy,
    customer: { id: 2 },
    orders_to_redact: [],
  });
  await drain(f);
  expect(f.seen.slice(0, 3)).toEqual(["scopes", "stop", "stop"]);
  // Receipts in the same millisecond are ordered by random UUID.
  expect(f.seen.slice(3).sort()).toEqual(["customer", "export"]);
});

test("queued redaction keeps its boundary after reinstall and delayed replay after two uninstalls", async () => {
  const f = fixture("redaction");
  const privacy = { shop_id: f.id, shop_domain: f.target.shop };
  const uninstalled = { id: f.id, myshopify_domain: f.target.shop };
  const date = (name: string) =>
    timestamp(name, { withTimezone: true }).notNull();
  const outbox = pgTable("fixture_redaction_outbox", {
    id: text("id").primaryKey(),
    tenant: text("tenant").notNull(),
    shop: text("shop").notNull(),
    shopId: text("shop_id").notNull(),
    generation: text("generation").notNull(),
    cutoff: date("cutoff"),
  });
  const records = pgTable("fixture_shop_records", {
    id: text("id").primaryKey(),
    tenant: text("tenant").notNull(),
    shop: text("shop").notNull(),
    generation: text("generation").notNull(),
    createdAt: date("created_at"),
  });
  await db.execute(sql`create table fixture_redaction_outbox (
    id text primary key, tenant text not null, shop text not null, shop_id text not null,
    generation text not null, cutoff timestamptz not null)`);
  await db.execute(sql`create table fixture_shop_records (
    id text primary key, tenant text not null, shop text not null, generation text not null,
    created_at timestamptz not null)`);
  const recordBoundary = f.handlers.redactShop;
  f.handlers.redactShop = async (event, tx) => {
    await tx.insert(outbox).values({ id: event.id, ...event.boundary });
    await recordBoundary(event, tx);
  };

  const first = await f.install();
  await f.send("shop/redact", privacy); // missed uninstall
  await drain(f, retire(first.generation));
  const next = await f.install();
  const [queued] = await db.select().from(outbox);
  const firstBoundary = f.boundaries[0];
  expect(queued).toMatchObject({
    ...firstBoundary,
    ...first,
    shopId: f.shopId,
  });
  await db.insert(records).values([
    { ...first, id: "retired", createdAt: queued.cutoff },
    {
      ...first,
      id: "past-cutoff",
      createdAt: new Date(queued.cutoff.getTime() + 1),
    },
    { ...next, id: "reinstalled", createdAt: queued.cutoff },
  ]);
  await db
    .delete(records)
    .where(
      and(
        eq(records.tenant, queued.tenant),
        eq(records.shop, queued.shop),
        eq(records.generation, queued.generation),
        lte(records.createdAt, queued.cutoff),
      ),
    );
  expect(
    (await db.select({ id: records.id }).from(records).orderBy(records.id)).map(
      ({ id }) => id,
    ),
  ).toEqual(["past-cutoff", "reinstalled"]);
  await f.app.client(next).ensureFresh();

  await f.send("app/uninstalled", uninstalled);
  await drain(f, retire(next.generation));
  await f.send("shop/redact", privacy, "replayed-after-second-uninstall");
  await drain(f, async ({ previous, retired }) => {
    expect(previous).toContainEqual({
      outcome: "redact",
      generation: first.generation,
    });
    expect(retired.map(({ generation }) => generation)).toEqual(
      expect.arrayContaining([first.generation, next.generation]),
    );
    return { outcome: "defer" };
  });
  expect(f.boundaries).toEqual([firstBoundary]);
  expect(await f.app.pendingWebhooks()).toHaveLength(1);
  await drain(f, redact(first.generation));
  expect(f.boundaries).toEqual([firstBoundary]);
  await f.send(
    "shop/redact",
    privacy,
    "independently-confirmed-second-redaction",
  );
  await drain(f, redact(next.generation));
  expect(f.boundaries.map(({ generation }) => generation)).toEqual([
    first.generation,
    next.generation,
  ]);
});

test("encrypted replacement survives an OAuth identity timeout and resumes without the code", async () => {
  const f = fixture("pending");
  const old = await f.install();
  const q = `code=abc&shop=${f.target.shop}&state=nonce&timestamp=${now()}`;
  const url = new URL(
    "https://app.example/callback?" +
      q +
      "&hmac=" +
      createHmac("sha256", secret).update(q).digest("hex"),
  );
  let consumes = 0;
  f.state.identityTimeout = true;
  await expect(
    f.app.callback(f.target, url, async () => ++consumes === 1),
  ).rejects.toMatchObject({ code: "temporary" });
  expect(consumes).toBe(1);
  const [pending] = await db
    .select()
    .from(schema.pendingGrants)
    .where(eq(schema.pendingGrants.shop, f.target.shop));
  expect(pending.credentials).toBeTruthy();
  expect(pending.credentials).not.toContain("refresh-pending");
  expect((await f.read()).credentials).toBeNull();
  await expect(f.app.client(old).ensureFresh()).rejects.toMatchObject({
    code: "inactive",
  });
  await expect(f.app.client(pending).ensureFresh()).rejects.toMatchObject({
    code: "inactive",
  });
  await expect(
    f.app.resumeBind({ ...f.target, tenant: "other" }),
  ).rejects.toMatchObject({ code: "inactive" });
  f.state.identityTimeout = false;
  const job = await createShopify(f.config).resumeBind(f.target);
  expect(job.generation).toBe(pending.generation);
  expect(f.state.grantsIssued).toBe(2);
  await f.app.client(job).ensureFresh();
});

test("delayed bind ignores scope updates older than the verified grants", async () => {
  const f = fixture("delayed-scopes");
  f.state.identityTimeout = true;
  await expect(f.install()).rejects.toMatchObject({ code: "temporary" });
  const startedAt = new Date(Date.now() - 60000);
  await db
    .update(schema.pendingGrants)
    .set({ startedAt })
    .where(eq(schema.pendingGrants.shop, f.target.shop));
  f.state.identityTimeout = false;
  const resumedAt = Date.now();
  await f.app.resumeBind(f.target);
  await f.send("app/scopes_update", {
    shop_id: f.shopId,
    current: ["read_orders"],
    updated_at: new Date(startedAt.getTime() + 30000).toISOString(),
  });
  await drain(f);
  const row = await f.read();
  expect(row.scopes).toEqual(f.state.grants);
  expect(row.installedAt).toEqual(startedAt);
  expect(row.scopesAt.getTime()).toBeGreaterThanOrEqual(resumedAt);
  expect(f.seen).toEqual([]);
});

test("a failed write after a worker refresh signals grant recovery", async () => {
  const f = fixture("refresh-write");
  const job = await f.install();
  const before = await f.read();
  await db.execute(sql`alter table shopify_installations add constraint fixture_no_rotation
    check (shop <> 'refresh-write.myshopify.com' or expires < installed_at + interval '5 minutes')`);
  try {
    await expect(f.app.client(job).query("{shop{id}}")).rejects.toMatchObject({
      code: "grant_recovery",
    });
    expect(f.state.refreshes).toBe(1);
    expect(f.state.calls).toBe(3); // exchange, identity, refresh only
    expect((await f.read()).credentials).toBe(before.credentials);
  } finally {
    await db.execute(
      sql`alter table shopify_installations drop constraint fixture_no_rotation`,
    );
  }
});

test("a failed commit after a pending refresh signals grant recovery", async () => {
  const f = fixture("pending-commit");
  f.state.identityTimeout = true;
  await expect(f.install()).rejects.toMatchObject({ code: "temporary" });
  f.state.identityTimeout = false;
  await db.update(schema.pendingGrants)
    .set({ expires: new Date(0) })
    .where(eq(schema.pendingGrants.shop, f.target.shop));
  await db.execute(sql`create function reject_pending_rotation() returns trigger
    language plpgsql as $$ begin raise exception 'failed commit'; end $$`);
  try {
    await db.execute(sql`create constraint trigger reject_pending_rotation
      after update on shopify_pending_grants deferrable initially deferred
      for each row when (new.shop = 'pending-commit.myshopify.com')
      execute function reject_pending_rotation()`);
    await expect(f.app.resumeBind(f.target)).rejects.toMatchObject({
      code: "grant_recovery",
    });
    expect(f.state.refreshes).toBe(1);
    expect(f.state.calls).toBe(3); // no identity probe after a failed commit
    expect(await f.read()).toBeUndefined();
  } finally {
    await db.execute(sql`drop function reject_pending_rotation() cascade`);
  }
});

test("a failed post-exchange write leaves the old grant fenced and needs fresh authorization", async () => {
  const f = fixture("failed-write");
  const old = await f.install();
  await db.execute(sql`alter table shopify_pending_grants add constraint fixture_no_grant
    check (shop <> 'failed-write.myshopify.com' or credentials is null)`);
  try {
    await expect(f.install()).rejects.toMatchObject({ code: "grant_recovery" });
    expect(f.state.grantsIssued).toBe(2);
    expect((await f.read()).credentials).toBeNull();
    await expect(f.app.resumeBind(f.target)).rejects.toMatchObject({
      code: "grant_recovery",
    });
    await expect(f.app.client(old).ensureFresh()).rejects.toMatchObject({
      code: "inactive",
    });
  } finally {
    await db.execute(
      sql`alter table shopify_pending_grants drop constraint fixture_no_grant`,
    );
  }
  const next = await f.install();
  expect(next.generation).not.toBe(old.generation);
  await f.app.client(next).ensureFresh();
});

test.skipIf(!uri)(
  "separate Postgres connection acknowledges and fences uninstall during blocked refresh",
  async () => {
    const f = fixture("blocked");
    const job = await f.install();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    f.state.beforeRefresh = async () => {
      entered.resolve();
      await release.promise;
    };
    const ingress = postgres(uri!, {
      max: 1,
      connection: { search_path: namespace },
    });
    const receiver = createShopify({ ...f.config, db: postgresDb(ingress) });
    const query = f.app
      .client(job)
      .query("{shop{id}}")
      .catch((error) => error);
    try {
      await entered.promise;
      const payload = { id: f.id, myshopify_domain: job.shop };
      const send = () =>
        f.send(
          "app/uninstalled",
          payload,
          "blocked-retry",
          undefined,
          false,
          receiver,
        );
      const deadline = AbortSignal.timeout(4000);
      const timeout = new Promise<never>((_, reject) =>
        deadline.addEventListener(
          "abort",
          () => reject(Error("Webhook missed deadline")),
          { once: true },
        ),
      );
      for (let retry = 0; retry < 2; retry++) {
        expect((await Promise.race([send(), timeout])).status).toBe(200);
      }
      expect(await receiver.pendingWebhooks()).toHaveLength(1);
      // Only release the Shopify response after durable acknowledgement and retry.
      release.resolve();
      expect(await query).toMatchObject({ code: "inactive" });
      expect(f.state.calls).toBe(3); // exchange, identity, blocked refresh; no worker query
      await drain(f, retire(job.generation));
      expect((await f.read()).credentials).toBeNull();
      await expect(f.app.client(job).ensureFresh()).rejects.toMatchObject({
        code: "inactive",
      });
    } finally {
      release.resolve();
      await query;
      await ingress.end();
    }
  },
);

test("ListOnce UI rollback retains the single refresh owner and leaves untouched installs usable", async () => {
  const moved = fixture("listonce-moved");
  const untouched = fixture("listonce-untouched");
  const job = await moved.install();
  // This map represents persisted connection ownership, independent of UI rollout.
  const owners = new Map([[job.shop, job]]);
  let newBinds = true;
  const bindNew = async () => {
    if (!newBinds) throw Error("New binds are paused");
    const next = await moved.install();
    owners.set(next.shop, next);
  };
  let legacyToken = "refresh-listonce-untouched-0";
  const legacyRefresh = async (shop: string) => {
    if (owners.has(shop)) throw Error("Package owns this connection");
    const { config } = untouched;
    const response = await config.fetch(`https://${shop}/admin/oauth/access_token`, {
      body: JSON.stringify({
        grant_type: "refresh_token",
        refresh_token: legacyToken,
      }),
    });
    const grant = await response.json() as { refresh_token: string };
    legacyToken = grant.refresh_token;
  };
  const run = async (shop: string) => {
    const owner = owners.get(shop);
    if (owner) return createShopify(moved.config).client(owner).ensureFresh();
    return legacyRefresh(shop);
  };
  await run(untouched.target.shop);
  newBinds = false;
  await expect(bindNew()).rejects.toThrow("New binds are paused");
  await Promise.all([run(job.shop), run(job.shop), run(untouched.target.shop)]);
  await expect(legacyRefresh(job.shop)).rejects.toThrow(
    "Package owns this connection",
  );
  expect(moved.state.refreshes).toBe(1);
  expect(untouched.state.refreshes).toBe(2);
  expect(owners.get(job.shop)).toEqual(job);
  expect((await moved.read()).status).toBe("active");
});

test("ciphertext cannot be moved between installations", async () => {
  const source = fixture("source");
  const other = fixture("destination", source.config.key);
  const first = await source.install();
  const { credentials } = await source.read();
  const replacement = await source.install();
  expect(replacement.generation).not.toBe(first.generation);
  // The replacement differs only in generation. Both shops use the same key.
  for (const [f, job] of [
    [source, replacement],
    [other, await other.install()],
  ] as const) {
    await db
      .update(schema.installations)
      .set({ credentials })
      .where(eq(schema.installations.shop, job.shop));
    await expect(f.app.client(job).ensureFresh()).rejects.toMatchObject({
      code: "undecryptable",
    });
    expect(f.state.refreshes).toBe(0);
  }
});

for (const outcome of ["invalidDecision", "undecryptable"] as const) {
  test(`quarantines ${outcome} once and keeps uninstall fenced until recovery`, async () => {
    const f = fixture(outcome.toLowerCase());
    const job = await f.install();
    await f.send("app/uninstalled", { id: f.id, myshopify_domain: job.shop });
    const deliveries = schema.deliveries;
    const [receipt] = await db
      .select()
      .from(deliveries)
      .where(eq(deliveries.shop, job.shop));
    const worker =
      outcome === "undecryptable"
        ? createShopify({ ...f.config, key: randomBytes(32) })
        : f.app;
    let calls = 0;
    await worker.processWebhook(receipt.id, f.handlers, async () => {
      calls++;
      return { outcome: "redact", generation: job.generation };
    });
    expect(calls).toBe(outcome === "undecryptable" ? 0 : 1);
    const filter = eq(deliveries.id, receipt.id);
    const [failed] = await db.select().from(deliveries).where(filter);
    expect(failed.decision).toEqual({ outcome });
    expect(failed.processedAt).toBeInstanceOf(Date);
    expect(failed.payload).toBe(receipt.payload);
    expect(await f.app.pendingWebhooks()).not.toContainEqual({
      id: receipt.id,
      receivedAt: receipt.receivedAt,
    });
    await f.app.processWebhook(receipt.id, f.handlers, ignore);
    expect(f.seen).toEqual([]);
    await expect(f.app.client(job).ensureFresh()).rejects.toMatchObject({
      code: "inactive",
    });

    await db
      .update(deliveries)
      .set({ processedAt: null, decision: null })
      .where(filter);
    await drain(f, retire(job.generation));
    expect(f.seen).toEqual(["stop"]);
    const [completed] = await db.select().from(deliveries).where(filter);
    expect(completed.payload).toBeNull();
    expect(completed.decision?.outcome).toBe("retire");
  });
}

for (const scenario of [
  "invalid-cutoff",
  "future-cutoff",
  "before-install",
  "wrong-shop",
  "wrong-generation",
  "new-pending",
  "before-pending",
  "missing-boundary",
]) {
  test(`quarantines an invalid lifecycle decision for ${scenario}`, async () => {
    const f = fixture(scenario);
    const pendingOnly = scenario === "before-pending";
    const job = pendingOnly
      ? { ...f.target, generation: randomUUID() }
      : await f.install();
    const addPending = () =>
      db.insert(schema.pendingGrants).values({
        ...job,
        app: clientId,
        generation: pendingOnly ? job.generation : randomUUID(),
        startedAt: new Date(),
      });
    if (pendingOnly) await addPending();
    if (scenario === "missing-boundary") {
      await f.send("shop/redact", { shop_id: f.id, shop_domain: job.shop });
    } else {
      await f.send("app/uninstalled", {
        id: scenario === "wrong-shop" ? f.id + 1 : f.id,
        myshopify_domain: job.shop,
      });
    }
    await drain(f, async () => {
      if (scenario === "missing-boundary")
        return { outcome: "redact", generation: job.generation };
      if (scenario === "new-pending") await addPending();
      let cutoff = new Date();
      if (scenario === "invalid-cutoff") cutoff = new Date(NaN);
      if (scenario === "future-cutoff") cutoff = new Date(Date.now() + 60_000);
      if (scenario.startsWith("before-")) cutoff = new Date(0);
      return {
        outcome: "retire",
        generation: scenario === "wrong-generation" ? randomUUID() : job.generation,
        cutoff,
      };
    });
    const [receipt] = await db
      .select()
      .from(schema.deliveries)
      .where(eq(schema.deliveries.shop, job.shop));
    expect(receipt.decision).toEqual({ outcome: "invalidDecision" });
    expect(receipt.processedAt).toBeInstanceOf(Date);
    expect(receipt.payload).toBeTruthy();
    expect(f.seen).toEqual([]);
    if (!pendingOnly) expect((await f.read()).status).toBe("active");
    if (pendingOnly || scenario === "new-pending") {
      const pending = await db
        .select()
        .from(schema.pendingGrants)
        .where(eq(schema.pendingGrants.shop, job.shop));
      expect(pending).toHaveLength(1);
    }
  });
}

test("defers a slightly future retirement until the same cutoff is due", async () => {
  const { setSystemTime } = await import("bun:test");
  const f = fixture("clock-skew");
  const job = await f.install();
  await f.send("app/uninstalled", { id: f.id, myshopify_domain: job.shop });
  const now = Date.now();
  const cutoff = new Date(now + 5_000);
  const reconcile: Reconcile = async () => ({
    outcome: "retire",
    generation: job.generation,
    cutoff,
  });
  try {
    setSystemTime(now);
    await drain(f, reconcile);
    const [receipt] = await db
      .select()
      .from(schema.deliveries)
      .where(eq(schema.deliveries.shop, job.shop));
    expect(receipt.processedAt).toBeNull();
    expect(receipt.decision).toBeNull();
    expect(f.seen).toEqual([]);
    await expect(f.app.client(job).ensureFresh()).rejects.toMatchObject({
      code: "inactive",
    });
    setSystemTime(cutoff);
    await drain(f, reconcile);
    expect(f.seen).toEqual(["stop"]);
    expect((await f.read()).status).toBe("uninstalled");
  } finally {
    setSystemTime();
  }
});

test("discards the stale decision when a receipt changes during reconciliation", async () => {
  const f = fixture("receipt-changed");
  const job = await f.install();
  await f.send("app/uninstalled", { id: f.id, myshopify_domain: job.shop });
  const deliveries = schema.deliveries;
  await drain(f, async ({ id }) => {
    await db
      .update(deliveries)
      .set({ payload: "replacement" })
      .where(eq(deliveries.id, id));
    return { outcome: "retire", generation: job.generation, cutoff: new Date() };
  });
  const [receipt] = await db
    .select()
    .from(deliveries)
    .where(eq(deliveries.shop, job.shop));
  expect(receipt.payload).toBe("replacement");
  expect(receipt.processedAt).toBeNull();
  expect(receipt.decision).toBeNull();
  expect(f.seen).toEqual([]);
  expect((await f.read()).status).toBe("active");
});

test("migration indexes pending deliveries in polling order", async () => {
  const indexes = pgTable("pg_indexes", {
    schema: text("schemaname"),
    table: text("tablename"),
    definition: text("indexdef"),
  });
  const [match] = await db
    .select({ definition: indexes.definition })
    .from(indexes)
    .where(and(
      eq(indexes.schema, sql`current_schema()`),
      eq(indexes.table, "shopify_deliveries"),
      sql`${indexes.definition} like '%(app, received_at, id) WHERE (processed_at IS NULL)'`,
    ));
  expect(match).toBeDefined();
});

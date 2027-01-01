import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { drizzle as postgresDb } from "drizzle-orm/postgres-js";
import { eq, sql } from "drizzle-orm";
import postgres from "postgres";
import { generateDrizzleJson, generateMigration } from "drizzle-kit/api";
import { createShopify, type Handlers } from "./index";
import * as schema from "./schema/postgres";

const uri = process.env.SHOPIFY_TEST_DATABASE_URL;
const namespace = "test_" + randomBytes(8).toString("hex");
const pg = uri && postgres(uri, { connection: { search_path: namespace } });
const db = pg ? postgresDb(pg) : drizzle(new PGlite());
beforeAll(async () => {
  if (pg) await pg`create schema ${pg(namespace)}`;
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
function jwt(shop: string, overrides = {}) {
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
    createHmac("sha256", secret).update(encoded).digest("base64url")
  );
}

function fixture(name: string) {
  const target = { tenant: name, shop: name + ".myshopify.com" };
  const id = Math.floor(Math.random() * 100000000);
  const shopId = "gid://shopify/Shop/" + id;
  const installationId = "gid://shopify/AppInstallation/" + id;
  const state = {
    refreshes: 0,
    failure: 0,
    calls: 0,
    grants: ["write_products"],
    wrongShop: false,
  };
  const config = {
    db,
    clientId,
    secret,
    key: randomBytes(32),
    hostName: "app.example",
    apiVersion: "2026-10",
    fetch: (async (input: string, init: RequestInit) => {
      state.calls++;
      expect(new URL(input).hostname).toBe(target.shop);
      const body = JSON.parse(String(init.body));
      if (input.endsWith("/oauth/access_token")) {
        if (body.grant_type === "refresh_token") {
          expect(body.refresh_token).toBe("refresh-" + name);
          state.refreshes++;
          await Bun.sleep(15);
          if (state.failure)
            return Response.json(
              { error: "invalid_grant" },
              { status: state.failure },
            );
        } else {
          expect(body.expiring).toBe("1");
          expect(body.code || body.subject_token).toBeTruthy();
        }
        return Response.json({
          access_token: "access-" + name,
          refresh_token: "refresh-" + name,
          expires_in: body.refresh_token ? 3600 : 10,
          refresh_token_expires_in: 86400,
          scope: "read_orders",
        });
      }
      expect(new Headers(init.headers).get("X-Shopify-Access-Token")).toBe(
        "access-" + name,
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
    async redactShop() {
      seen.push("shop");
    },
  };
  function send(
    topic: string,
    data: object,
    delivery: string = randomUUID(),
    time = new Date(Date.now() + 1000),
    bad = false,
  ) {
    const body = JSON.stringify(data, null, 2);
    return app.webhook(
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
      handlers,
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
    id,
    shopId,
    installationId,
  };
}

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
  expect(
    await a.app
      .client(job)
      .missing(["read_products", "read_orders", "read_fulfillments"]),
  ).toEqual(["read_orders"]);
  await expect(
    a.app.client(job).query("{orders(first:1){nodes{id}}}"),
  ).rejects.toMatchObject({ code: "denied" });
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
test("raw bytes, signed shop, rollback, retries, scopes, uninstall, privacy and reinstall", async () => {
  const f = fixture("events");
  const old = f.app.client(await f.install());
  const payload = { id: f.id, myshopify_domain: f.target.shop };
  const topic = "app/uninstalled";
  expect((await f.send(topic, payload, "bad", undefined, true)).status).toBe(
    401,
  );
  expect((await f.send(topic, { ...payload, id: 1 })).status).toBe(401);
  await f.send("app/scopes_update", {
    shop_id: f.shopId,
    admin_graphql_api_id: f.installationId,
    current: ["read_orders"],
    updated_at: new Date(Date.now() + 500).toISOString(),
  });
  expect((await f.read()).scopes).toEqual(["read_orders"]);
  const stop = f.handlers.uninstall;
  f.handlers.uninstall = async () => {
    throw Error("queue down");
  };
  await expect(f.send(topic, payload, "retry")).rejects.toThrow("queue down");
  expect((await f.read()).status).toBe("active");
  f.handlers.uninstall = stop;
  await Promise.all([
    f.send(topic, payload, "retry"),
    f.send(topic, payload, "retry"),
  ]);
  expect((await f.read()).credentials).toBeNull();
  await expect(old.ensureFresh()).rejects.toMatchObject({ code: "inactive" });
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
  const next = await f.install();
  await f.send(topic, payload, "late", new Date(0));
  await f.send(topic, payload, "retry");
  await expect(old.ensureFresh()).rejects.toMatchObject({ code: "inactive" });
  await f.app.client(next).ensureFresh();
  await f.send(topic, payload);
  await f.send("shop/redact", privacy);
  expect(await f.read()).toBeUndefined();
  expect(f.seen).toEqual([
    "scopes",
    "stop",
    "export",
    "customer",
    "stop",
    "shop",
  ]);
});

test("shop redaction survives a missed uninstall and ignores a pre-install delivery", async () => {
  const f = fixture("missed");
  await f.install();
  const payload = { shop_id: f.id, shop_domain: f.target.shop };
  await f.send("shop/redact", payload, "old-redaction", new Date(0));
  expect(f.seen).toEqual([]);
  await f.send("shop/redact", payload, "redaction");
  await f.send("shop/redact", payload, "redaction");
  expect(f.seen).toEqual(["stop", "shop"]);
  expect(await f.read()).toBeUndefined();
});

test("ciphertext cannot be moved between installations", async () => {
  const a = fixture("source"),
    b = fixture("destination");
  await a.install();
  const job = await b.install();
  await db
    .update(schema.installations)
    .set({ credentials: (await a.read()).credentials })
    .where(eq(schema.installations.shop, job.shop));
  await expect(b.app.client(job).ensureFresh()).rejects.toThrow();
  expect(b.state.refreshes).toBe(0);
});

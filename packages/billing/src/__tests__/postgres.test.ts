import { describe, test, expect, afterAll, setDefaultTimeout } from "bun:test";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { sql } from "drizzle-orm";
import * as schema from "../schema/postgres";
import { enqueueUsage, reportPendingUsage } from "../usage";
import { processEvent } from "../webhooks";
import { changePlan } from "../plan-change";
import { syncSubscription } from "../subscriptions";
import { FakeStripe } from "../testing/fake-stripe";
import { testConfig } from "../testing/config";
import eventFixture from "../testing/fixtures/event.json";
import type { BillingContext, BillingDb } from "../types";

/**
 * Concurrency checks that need a real Postgres server: PGlite runs one
 * transaction at a time, so FOR UPDATE SKIP LOCKED is only exercised here.
 * setup() drops and recreates the billing tables, so the suite runs only when
 * BILLING_TEST_DATABASE_URL is a postgres URL (a dedicated variable, separate
 * from an application's DATABASE_URL) AND BILLING_TEST_ALLOW_DROP=1 (an explicit
 * destructive opt-in). Otherwise it skips; CI sets REQUIRE_POSTGRES so a missing
 * variable fails the job.
 */

const url = process.env.BILLING_TEST_DATABASE_URL ?? "";
const hasUrl = /^postgres(ql)?:/.test(url);
const allowDrop = process.env.BILLING_TEST_ALLOW_DROP === "1";
const hasPostgres = hasUrl && allowDrop;

const missing: string[] = [];
if (!hasUrl) missing.push("BILLING_TEST_DATABASE_URL (a postgres:// or postgresql:// URL)");
if (!allowDrop) missing.push("BILLING_TEST_ALLOW_DROP=1");

if (process.env.REQUIRE_POSTGRES && !hasPostgres) {
  // The URL is never printed: it may carry credentials and this ends up in CI logs.
  throw new Error(`REQUIRE_POSTGRES is set but the billing Postgres tests are missing: ${missing.join(", ")}`);
}

if (!hasPostgres) {
  console.warn(
    `Skipping billing Postgres tests (the suite drops and recreates the billing tables). Missing: ${missing.join(", ")}`
  );
}

// Each test pushes the schema to a real server first, which is slow on a loaded machine.
setDefaultTimeout(30_000);

const clients: ReturnType<typeof postgres>[] = [];
afterAll(async () => {
  await Promise.all(clients.map((c) => c.end({ timeout: 5 })));
});

/** Polls until some backend is blocked on a lock, so a test knows a call is waiting instead of guessing with a sleep. */
async function waitForLockWaiter(db: BillingDb, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = (await (db as unknown as ReturnType<typeof drizzle>).execute(
      sql`select 1 from pg_stat_activity where wait_event_type = 'Lock' and pid <> pg_backend_pid()`
    )) as unknown as unknown[];
    if (rows.length > 0) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`no backend started waiting on a lock within ${timeoutMs} ms`);
}

async function setup(): Promise<BillingDb> {
  const client = postgres(url, { max: 6, onnotice: () => {} });
  clients.push(client);
  const db = drizzle(client, { schema });
  await db.execute(
    sql`drop table if exists billing_customer, billing_subscription, billing_webhook_event, billing_usage_report`
  );
  const { pushSchema } = await import("drizzle-kit/api");
  // drizzle-kit's pushSchema reads `result.rows` off every execute(), but
  // postgres-js returns the rows array directly.
  const pushTarget = { execute: async (q: unknown) => ({ rows: await db.execute(q as never) }) };
  // Only billing tables. CI runs the other packages' Postgres tests against the
  // same database first; without the filter drizzle-kit sees their tables, asks
  // interactively whether one was renamed to a billing table, and fails with
  // "Interactive prompts require a TTY terminal".
  const { apply } = await pushSchema(schema, pushTarget as never, ["public"], ["billing_*"]);
  await apply();
  return db as unknown as BillingDb;
}

describe.skipIf(!hasPostgres)("against a real Postgres server", () => {
  test("concurrent reporters send every pending row exactly once", async () => {
    const db = await setup();
    const fake = new FakeStripe();
    // Slow Stripe down so the reporters overlap.
    const realFetch = fake.fetch;
    const slow = async (input: string | URL | Request, init?: RequestInit) => {
      await new Promise((r) => setTimeout(r, 15));
      return realFetch(input, init);
    };
    const stripe = (await import("../stripe-client")).createStripeClient("sk_test_fake", {
      httpClient: (await import("stripe")).default.createFetchHttpClient(slow as typeof fetch),
      maxNetworkRetries: 0,
    });
    const ctx: BillingContext = { db, stripe, config: testConfig };

    await db.insert(schema.billingCustomer).values({ subjectId: "1", stripeCustomerId: "cus_1", livemode: false });
    await db.insert(schema.billingSubscription).values({
      planHistory: [],
      stripeSubscriptionId: "sub_1",
      subjectId: "1",
      stripeCustomerId: "cus_1",
      status: "active",
      planKey: "pro",
      overagePriceId: "price_over",
      billingInterval: "month",
      billingIntervalCount: 1,
      currentPeriodStart: new Date(Date.now() - 86_400_000),
      currentPeriodEnd: new Date(Date.now() + 20 * 86_400_000),
      livemode: false,
      syncedAt: new Date(),
    });
    const ids = Array.from({ length: 30 }, (_, i) => `run_${i}`);
    for (const id of ids) await enqueueUsage(ctx, { sourceId: id, subjectId: "1", value: 2, occurredAt: new Date() });

    const summaries = await Promise.all([1, 2, 3, 4].map(() => reportPendingUsage(ctx, { limit: 30 })));

    const sentCalls = fake.requests.filter((r) => r.path === "/v1/billing/meter_events").map((r) => r.params.identifier);
    expect(sentCalls.sort()).toEqual(ids.map((id) => `test:${id}`).sort());
    expect(summaries.reduce((n, s) => n + s.sent, 0)).toBe(30);
    const statuses = await db.select({ status: schema.billingUsageReport.status }).from(schema.billingUsageReport);
    expect(statuses.every((s) => s.status === "sent")).toBe(true);
  });

  test("concurrent syncs of one plan change record it once", async () => {
    const db = await setup();
    const fake = new FakeStripe();
    fake.now = Math.floor(Date.now() / 1000);
    fake.addPrice({ id: "price_pro", lookupKey: "test_pro_monthly" });
    fake.addPrice({ id: "price_team", lookupKey: "test_team_monthly", unitAmount: 7900 });
    fake.putSubscription({
      id: "sub_1",
      customer: "cus_1",
      status: "active",
      priceIds: ["price_pro"],
      startDate: fake.now - 3600,
      periodStart: fake.now - 3600,
      periodEnd: fake.now + 86_400,
      metadata: { subject_id: "1" },
    });
    const ctx: BillingContext = { db, stripe: fake.client(), config: testConfig };
    await syncSubscription(ctx, "sub_1");
    await ctx.stripe.subscriptions.update("sub_1", { items: [{ id: "si_sub_1_0", price: "price_team" }] });

    await Promise.all(Array.from({ length: 5 }, () => syncSubscription(ctx, "sub_1")));

    const [row] = await db.select().from(schema.billingSubscription);
    expect(row!.planHistory).toEqual([
      { plan: "pro", from: new Date((fake.now - 3600) * 1000).toISOString() },
      { plan: "team", from: new Date(fake.now * 1000).toISOString() },
    ]);
  });

  test("the same event delivered twice at once leaves one event row and one subscription row", async () => {
    const db = await setup();
    const fake = new FakeStripe();
    fake.addPrice({ id: "price_pro", lookupKey: "test_pro_monthly" });
    fake.putSubscription({ id: "sub_1", customer: "cus_1", status: "active", priceIds: ["price_pro"], metadata: { subject_id: "1" } });
    const ctx: BillingContext = { db, stripe: fake.client(), config: testConfig };
    const event = {
      ...structuredClone(eventFixture),
      id: "evt_concurrent",
      type: "customer.subscription.updated",
      data: { object: { id: "sub_1", object: "subscription" } },
    } as never;

    const outcomes = await Promise.all([processEvent(ctx, event), processEvent(ctx, event)]);

    expect(outcomes.filter((o) => o === "processed").length).toBeGreaterThanOrEqual(1);
    expect(await db.select().from(schema.billingWebhookEvent)).toHaveLength(1);
    expect(await db.select().from(schema.billingSubscription)).toHaveLength(1);
  });

  /** A client whose first request for sub_1 is answered only when `release` is called, after `onRead` ran. */
  async function heldClient(fake: FakeStripe, onRead: () => void = () => {}) {
    let reads = 0;
    let started!: () => void;
    const firstRead = new Promise<void>((r) => (started = r));
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const fetchHeld = async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const response = await fake.fetch(input, init);
      if (url.includes("/v1/subscriptions/sub_1") && ++reads === 1) {
        onRead();
        started();
        await hold;
      }
      return response;
    };
    const Stripe = (await import("stripe")).default;
    const stripe = (await import("../stripe-client")).createStripeClient("sk_test_fake", {
      httpClient: Stripe.createFetchHttpClient(fetchHeld as typeof fetch),
      maxNetworkRetries: 0,
    });
    return { stripe, firstRead, release, reads: () => reads };
  }

  // The first sync reads Pro, Stripe moves to Team, and the first answer is slow.
  // The second sync reads Team and stores it. The first must not write Pro over it.
  test.each(["a new", "a stored"])("a slow answer never replaces the newer state another sync stored (%s subscription)", async (kind) => {
    const db = await setup();
    const fake = new FakeStripe();
    fake.addPrice({ id: "price_pro", lookupKey: "test_pro_monthly" });
    fake.addPrice({ id: "price_team", lookupKey: "test_team_monthly" });
    const put = (priceId: string) =>
      fake.putSubscription({ id: "sub_1", customer: "cus_1", status: "active", priceIds: [priceId], metadata: { subject_id: "1" } });
    put("price_pro");
    if (kind === "a stored") await syncSubscription({ db, stripe: fake.client(), config: testConfig }, "sub_1");
    const held = await heldClient(fake, () => void put("price_team"));
    const ctx: BillingContext = { db, stripe: held.stripe, config: testConfig };

    const first = syncSubscription(ctx, "sub_1");
    await held.firstRead;
    // It does not wait for the first one, which is still waiting for Stripe.
    await syncSubscription(ctx, "sub_1");
    expect((await db.select().from(schema.billingSubscription))[0]?.planKey).toBe("team");
    held.release();
    await first;

    expect((await db.select().from(schema.billingSubscription))[0]?.planKey).toBe("team");
    // The first asked Stripe again instead of storing its old answer.
    expect(held.reads()).toBe(3);
  });

  test("no connection is held while Stripe answers, so a pool of one still serves the app", async () => {
    await setup();
    const client = postgres(url, { max: 1, onnotice: () => {} });
    clients.push(client);
    const db = drizzle(client, { schema }) as unknown as BillingDb;
    const fake = new FakeStripe();
    fake.addPrice({ id: "price_pro", lookupKey: "test_pro_monthly" });
    const sub = fake.putSubscription({ id: "sub_1", customer: "cus_1", status: "active", priceIds: ["price_pro"], metadata: { subject_id: "1" } });
    const held = await heldClient(fake);
    const ctx: BillingContext = { db, stripe: held.stripe, config: testConfig };

    const webhook = processEvent(ctx, { ...structuredClone(eventFixture), id: "evt_1", type: "customer.subscription.updated", data: { object: sub } } as never);
    await held.firstRead;
    const query = await Promise.race([
      db.execute(sql`select 1`).then(() => "answered"),
      new Promise((r) => setTimeout(() => r("waited for Stripe"), 1000)),
    ]);
    held.release();
    expect(query).toBe("answered");
    expect(await webhook).toBe("processed");
  });

  test("many syncs of one subscription at once all end with Stripe's state", async () => {
    const db = await setup();
    const fake = new FakeStripe();
    fake.addPrice({ id: "price_pro", lookupKey: "test_pro_monthly" });
    fake.putSubscription({ id: "sub_1", customer: "cus_1", status: "active", priceIds: ["price_pro"], metadata: { subject_id: "1" } });
    const ctx: BillingContext = { db, stripe: fake.client(), config: testConfig };
    const results = await Promise.all(Array.from({ length: 10 }, () => syncSubscription(ctx, "sub_1")));
    expect(results.every((r) => r.outcome === "synced")).toBe(true);
    const [row] = await db.select().from(schema.billingSubscription);
    expect(row).toMatchObject({ planKey: "pro", version: 10 });
  });

  test("a second plan change waits for the first and is refused, so Stripe prorates once", async () => {
    const db = await setup();
    const fake = new FakeStripe();
    fake.addPrice({ id: "price_pro", lookupKey: "test_pro_monthly" });
    fake.addPrice({ id: "price_team", lookupKey: "test_team_monthly" });
    fake.putCustomer("cus_1", { subject_id: "1" });
    fake.putSubscription({ id: "sub_1", customer: "cus_1", status: "active", priceIds: ["price_pro"] });
    await db.insert(schema.billingCustomer).values({ subjectId: "1", stripeCustomerId: "cus_1", livemode: false });

    // The first update is held before Stripe applies it. Without the lock the
    // second call reads the old plan in the meantime and sends its own update.
    let updating!: () => void;
    const updateStarted = new Promise<void>((r) => (updating = r));
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const held = async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "POST") {
        updating();
        await hold;
      }
      return fake.fetch(input, init);
    };
    const Stripe = (await import("stripe")).default;
    const stripe = (await import("../stripe-client")).createStripeClient("sk_test_fake", {
      httpClient: Stripe.createFetchHttpClient(held as typeof fetch),
      maxNetworkRetries: 0,
    });
    const ctx: BillingContext = { db, stripe, config: testConfig };

    const first = changePlan(ctx, { subjectId: "1", plan: "team", unitsUsed: 0 });
    await updateStarted;
    const second = changePlan(ctx, { subjectId: "1", plan: "team", unitsUsed: 0 });
    second.catch(() => {}); // asserted below
    await waitForLockWaiter(db);
    release();

    expect(await first).toMatchObject({ toPlan: "team", synced: true });
    await expect(second).rejects.toMatchObject({ reason: "current_plan" });
    expect(fake.requests.filter((r) => r.method === "POST")).toHaveLength(1);
  });

  test("a webhook that read the old plan before a plan change does not store it over the new one", async () => {
    const db = await setup();
    const fake = new FakeStripe();
    fake.addPrice({ id: "price_pro", lookupKey: "test_pro_monthly" });
    fake.addPrice({ id: "price_team", lookupKey: "test_team_monthly" });
    fake.putCustomer("cus_1", { subject_id: "1" });
    fake.putSubscription({ id: "sub_1", customer: "cus_1", status: "active", priceIds: ["price_pro"] });
    await db.insert(schema.billingCustomer).values({ subjectId: "1", stripeCustomerId: "cus_1", livemode: false });
    const plain: BillingContext = { db, stripe: fake.client(), config: testConfig };
    await syncSubscription(plain, "sub_1");

    // The webhook has read Pro and its answer is on the way.
    const held = await heldClient(fake);
    const webhook = syncSubscription({ ...plain, stripe: held.stripe }, "sub_1");
    await held.firstRead;

    // The plan change holds the row while Stripe applies it, and the webhook now wants to write.
    fake.afterHandling = async (r) => {
      if (r.method !== "POST") return;
      held.release();
      await waitForLockWaiter(db);
    };
    expect(await changePlan(plain, { subjectId: "1", plan: "team", unitsUsed: 0 })).toMatchObject({ toPlan: "team", synced: true });
    expect(await webhook).toMatchObject({ outcome: "synced" });

    const [row] = await db.select().from(schema.billingSubscription);
    expect(row).toMatchObject({ planKey: "team" });
    expect((row!.planHistory as { plan: string }[]).map((entry) => entry.plan)).toEqual(["pro", "team"]);
    // It asked Stripe again instead of storing its old answer.
    expect(held.reads()).toBeGreaterThan(1);
  });

  // INSERT ... ON CONFLICT DO NOTHING waits for a conflicting uncommitted
  // insert, so the follow-up SELECT sees a committed row and never reports a
  // false "conflict".
  describe("enqueueUsage against an uncommitted insert of the same sourceId", () => {
    async function race(finish: "commit" | "rollback") {
      const db = await setup();
      const ctx: BillingContext = { db, stripe: {} as never, config: testConfig };
      const record = { sourceId: "race_1", subjectId: "1", value: 3, occurredAt: new Date() };
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let inserted!: () => void;
      const firstInserted = new Promise<void>((r) => (inserted = r));
      let committedAt = 0;

      const first = (db as unknown as { transaction: (fn: (tx: BillingDb) => Promise<void>) => Promise<void> })
        .transaction(async (tx) => {
          expect(await enqueueUsage({ ...ctx, db: tx }, record)).toBe("enqueued");
          inserted();
          await gate;
          committedAt = Date.now();
          if (finish === "rollback") throw new Error("rollback");
        })
        .catch((err) => {
          if (finish !== "rollback") throw err;
        });
      await firstInserted;

      let resolvedAt = 0;
      const second = enqueueUsage(ctx, record).then((r) => {
        resolvedAt = Date.now();
        return r;
      });
      await waitForLockWaiter(db);
      release();
      await first;
      const result = await second;
      return { result, resolvedAt, committedAt };
    }

    test("resolves to duplicate, and only after the first transaction commits", async () => {
      const { result, resolvedAt, committedAt } = await race("commit");
      expect(result).toBe("duplicate");
      expect(resolvedAt).toBeGreaterThanOrEqual(committedAt);
    });

    test("resolves to enqueued when the first transaction rolls back", async () => {
      const { result, resolvedAt, committedAt } = await race("rollback");
      expect(result).toBe("enqueued");
      expect(resolvedAt).toBeGreaterThanOrEqual(committedAt);
    });
  });
});

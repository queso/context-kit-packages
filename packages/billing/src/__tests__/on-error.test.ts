import { beforeEach, describe, expect, test } from "bun:test";
import { UnknownSubjectError, UsageNotBilledError, SubjectMismatchError } from "../errors";
import type { BillingErrorContext } from "../on-error";
import { billingCustomer, billingWebhookEvent } from "../schema/postgres";
import { syncSubscription } from "../subscriptions";
import { testConfig } from "../testing/config";
import { FakeStripe } from "../testing/fake-stripe";
import { signedWebhookRequest, stripeEvent } from "../testing/webhooks";
import type { BillingContext } from "../types";
import { enqueueUsage, reportPendingUsage } from "../usage";
import { createWebhookHandler } from "../webhooks";
import { createTestDb } from "./helpers/db";

const SECRET = "whsec_snapshot";
const METER_SECRET = "whsec_thin";
const NOW = new Date("2026-01-20T00:00:00Z");
let fake: FakeStripe;
let ctx: BillingContext;
let calls: { error: unknown; context: BillingErrorContext }[];
let prices: Record<string, string>;

beforeEach(async () => {
  fake = new FakeStripe();
  calls = [];
  const { db } = await createTestDb();
  ctx = { db, stripe: fake.client(), config: testConfig, now: () => NOW, onError: (error, context) => void calls.push({ error, context }) };
  prices = fake.addCatalog(testConfig);
  await db.insert(billingCustomer).values({ subjectId: "1", stripeCustomerId: "cus_1", livemode: false });
  fake.putSubscription({ id: "sub_1", customer: "cus_1", status: "active", priceIds: [prices.pro!, prices.overage!] });
});

const post = async (event: Record<string, unknown>, context = ctx, secret = SECRET) =>
  createWebhookHandler(context, { secret: SECRET, meterErrorSecret: METER_SECRET })(await signedWebhookRequest(event, { secret }));
const updated = () => stripeEvent("customer.subscription.updated", fake.subscriptions.get("sub_1")!);

describe("onError in the webhook handler", () => {
  test("gets the error, the event id and the event type when processing fails", async () => {
    fake.failNext((r) => r.path === "/v1/subscriptions/sub_1", 503);
    const event = updated();
    expect((await post(event)).status).toBe(500);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.context).toEqual({ source: "webhook", eventId: String(event.id), eventType: "customer.subscription.updated" });
    expect((calls[0]!.error as Error).message).toContain("fake failure");
  });

  test("gets a typed error for a subject that is not known, and for one that does not match", async () => {
    const stray = fake.putSubscription({ id: "sub_2", customer: "cus_2", status: "active", priceIds: [prices.pro!] });
    expect((await post(stripeEvent("customer.subscription.created", stray))).status).toBe(500);
    const edited = fake.putSubscription({ id: "sub_1", customer: "cus_1", status: "active", priceIds: [prices.pro!], metadata: { subject_id: "2" } });
    expect((await post(stripeEvent("customer.subscription.updated", edited))).status).toBe(200);
    expect(calls.map((c) => c.error)).toEqual([expect.any(UnknownSubjectError), expect.any(SubjectMismatchError)]);
    expect(calls.map((c) => c.error)).toMatchObject([{ subscriptionId: "sub_2" }, { subscriptionId: "sub_1" }]);
  });

  test("gets an event of the other Stripe mode", async () => {
    expect((await post(updated(), { ...ctx, livemode: true })).status).toBe(500);
    expect(calls).toHaveLength(1);
    expect(String(calls[0]!.error)).toContain("mode");
  });

  test("is not called for a success, a duplicate, another app's event or a bad signature", async () => {
    const event = updated();
    await post(event);
    await post(event);
    await post(stripeEvent("customer.subscription.updated", fake.putSubscription({ id: "sub_x", customer: "cus_x", status: "active", priceIds: [prices.pro!], app: "other" })));
    expect((await post(updated(), ctx, "whsec_wrong")).status).toBe(400);
    expect(calls).toEqual([]);
  });

  test("gets the usage rows a meter error report turns into failures", async () => {
    await syncSubscription(ctx, "sub_1");
    await enqueueUsage(ctx, { sourceId: "run_1", subjectId: "1", value: 3, occurredAt: NOW });
    await reportPendingUsage(ctx);
    const notification = { id: "evt_thin", object: "v2.core.event", type: "v1.billing.meter.error_report_triggered", livemode: false, created: NOW.toISOString() };
    const sample = { error_message: "no such customer", request: { identifier: "test:run_1" } };
    fake.v2Events.set("evt_thin", {
      ...notification,
      data: { reason: { error_count: 1, error_types: [{ code: "meter_event_customer_not_found", error_count: 1, sample_errors: [sample] }] } },
    });
    expect((await post(notification, ctx, METER_SECRET)).status).toBe(200);
    expect(calls).toEqual([{ error: expect.any(UsageNotBilledError), context: { source: "usage", sourceId: "run_1", subjectId: "1" } }]);
    expect(calls[0]!.error).toMatchObject({ status: "failed", reason: "meter_event_customer_not_found: no such customer" });
  });
});

describe("onError gets whatever is stored as last_error of an event", () => {
  const lastErrors = async () => (await ctx.db.select().from(billingWebhookEvent)).map((row) => row.lastError);

  test("meter errors that match no usage row", async () => {
    const notification = { id: "evt_thin", object: "v2.core.event", type: "v1.billing.meter.no_meter_found", livemode: false, created: NOW.toISOString() };
    fake.v2Events.set("evt_thin", { ...notification, data: { reason: { error_count: 4, error_types: [{ code: "no_meter", error_count: 4, sample_errors: [] }] } } });
    expect((await post(notification, ctx, METER_SECRET)).status).toBe(200);
    expect(calls).toEqual([{ error: expect.any(UsageNotBilledError), context: { source: "webhook", eventId: "evt_thin", eventType: "v1.billing.meter.no_meter_found" } }]);
    expect(await lastErrors()).toEqual([(calls[0]!.error as UsageNotBilledError).reason]);
  });

  test("a meter error report Stripe no longer has", async () => {
    const notification = { id: "evt_gone", object: "v2.core.event", type: "v1.billing.meter.no_meter_found", livemode: false, created: NOW.toISOString() };
    expect((await post(notification, ctx, METER_SECRET)).status).toBe(200);
    expect(calls).toMatchObject([{ error: { statusCode: 404 }, context: { source: "webhook", eventId: "evt_gone" } }]);
    expect(await lastErrors()).toEqual(["resource_missing"]);
  });

  test("a subscription Stripe no longer has", async () => {
    const event = updated();
    fake.subscriptions.delete("sub_1");
    expect((await post(event)).status).toBe(200);
    expect(calls).toMatchObject([{ error: { code: "resource_missing" }, context: { source: "webhook", eventId: event.id } }]);
    expect(await lastErrors()).toEqual(["resource_missing"]);
  });

  test("an event without the id of its object", async () => {
    expect((await post(stripeEvent("customer.subscription.updated", { object: "subscription" }))).status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(await lastErrors()).toEqual(["missing_object_id"]);
  });
});

describe("onError in the usage reporter", () => {
  const enqueue = (sourceId: string, occurredAt = NOW) => enqueueUsage(ctx, { sourceId, subjectId: "1", value: 3, occurredAt });
  beforeEach(() => syncSubscription(ctx, "sub_1"));

  test("gets Stripe's error and the source id when a row could not be sent", async () => {
    await enqueue("run_1");
    fake.failNext((r) => r.path === "/v1/billing/meter_events", 503);
    expect((await reportPendingUsage(ctx)).retry).toBe(1);
    expect(calls).toEqual([{ error: expect.objectContaining({ statusCode: 503 }), context: { source: "usage", sourceId: "run_1", subjectId: "1" } }]);
  });

  test("gets the cause when a configuration problem stops the run, which still throws", async () => {
    await enqueue("run_1");
    fake.failNext((r) => r.path === "/v1/billing/meter_events", 401);
    await expect(reportPendingUsage(ctx)).rejects.toMatchObject({ reason: "authentication" });
    expect(calls).toMatchObject([{ error: { statusCode: 401 }, context: { sourceId: "run_1" } }]);
  });

  test("gets a typed error for usage that will not be billed", async () => {
    await enqueue("run_late", new Date("2025-12-31T00:00:00Z"));
    await enqueue("run_refused");
    fake.failNext((r) => r.params.identifier === "test:run_refused", 400, 1, { error: { type: "invalid_request_error", code: "payload_invalid_value", message: "bad value" } });
    await reportPendingUsage(ctx);
    expect(calls.map(({ error, context }) => [(error as UsageNotBilledError).status, (context as { sourceId: string }).sourceId]).sort()).toEqual([["failed", "run_refused"], ["late", "run_late"]]);
    for (const { error } of calls) expect(error).toBeInstanceOf(UsageNotBilledError);
  });

  test("gets a database error, and the rows after it are still sent", async () => {
    await enqueue("run_1");
    await enqueue("run_2");
    const { db } = ctx;
    let failures = 1;
    // Fails the first select after the row was claimed.
    const flaky = new Proxy(db, {
      get(target, key) {
        if (key === "select" && fake.requests.length === before && claimed && failures-- > 0) return () => { throw new Error("connection lost"); };
        if (key === "update") claimed = true;
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    let claimed = false;
    const before = fake.requests.length;
    expect(await reportPendingUsage({ ...ctx, db: flaky })).toMatchObject({ retry: 1, sent: 1 });
    expect(calls).toEqual([{ error: expect.objectContaining({ message: "connection lost" }), context: { source: "usage", sourceId: "run_1", subjectId: "1" } }]);
  });

  test("is not called for a sent row", async () => {
    await enqueue("run_1");
    await reportPendingUsage(ctx);
    expect(calls).toEqual([]);
  });
});

describe("a broken onError", () => {
  const hooks: [string, NonNullable<BillingContext["onError"]>][] = [
    ["that throws", () => { throw new Error("logger down"); }],
    ["that rejects", async () => { throw new Error("logger down"); }],
    ["that never settles", () => new Promise(() => {})],
  ];
  test.each(hooks)("%s changes neither the response nor the report", async (_name, onError) => {
    const unhandled: unknown[] = [];
    const listen = (reason: unknown) => void unhandled.push(reason);
    process.on("unhandledRejection", listen);
    const broken = { ...ctx, onError };
    fake.failNext((r) => r.path === "/v1/subscriptions/sub_1", 503);
    const response = await post(updated(), broken);
    expect([response.status, await response.json()]).toEqual([500, { error: "processing failed" }]);

    await syncSubscription(ctx, "sub_1");
    await enqueueUsage(ctx, { sourceId: "run_1", subjectId: "1", value: 3, occurredAt: NOW });
    fake.failNext((r) => r.path === "/v1/billing/meter_events", 503);
    expect(await reportPendingUsage(broken)).toMatchObject({ retry: 1 });
    await new Promise((r) => setTimeout(r, 0));
    process.off("unhandledRejection", listen);
    expect(unhandled).toEqual([]);
  });
});

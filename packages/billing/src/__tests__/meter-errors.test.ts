import { describe, test, expect, beforeEach } from "bun:test";
import { eq } from "drizzle-orm";
import { createWebhookHandler } from "../webhooks";
import { enqueueUsage, reportPendingUsage } from "../usage";
import { billingCustomer, billingSubscription, billingUsageReport, billingWebhookEvent } from "../schema/postgres";
import { createTestDb } from "./helpers/db";
import { FakeStripe } from "../testing/fake-stripe";
import { testConfig } from "../testing/config";
import type { BillingContext } from "../types";

const SECRET = "whsec_snapshot";
const METER_SECRET = "whsec_thin";
const NOW = new Date("2026-01-20T00:00:00Z");
let fake: FakeStripe;
let ctx: BillingContext;
let handler: (request: Request) => Promise<Response>;

beforeEach(async () => {
  fake = new FakeStripe();
  const { db } = await createTestDb();
  ctx = { db, stripe: fake.client(), config: testConfig, now: () => NOW };
  handler = createWebhookHandler(ctx, { secret: SECRET, meterErrorSecret: METER_SECRET });
  await db.insert(billingCustomer).values({ subjectId: "1", stripeCustomerId: "cus_1", livemode: false });
  await db.insert(billingSubscription).values({
    planHistory: [],
    stripeSubscriptionId: "sub_1",
    subjectId: "1",
    stripeCustomerId: "cus_1",
    status: "active",
    planKey: "pro",
    overagePriceId: "price_over",
    billingInterval: "month",
    billingIntervalCount: 1,
    currentPeriodStart: new Date("2026-01-01T00:00:00Z"),
    currentPeriodEnd: new Date("2026-02-01T00:00:00Z"),
    livemode: false,
    syncedAt: NOW,
  });
});

type SampleRequest = { identifier?: string; id?: string; idempotency_key?: string };
type ErrorType = { code: string; samples: { message: string; request: SampleRequest }[]; count?: number };

/**
 * The two example payloads of
 * https://docs.stripe.com/billing/subscriptions/usage-based/recording-usage-api
 * with other ids. The notification Stripe posts has no `data`; the full event at
 * GET /v2/core/events/{id} does.
 */
function meterErrorEvent(type: "v1.billing.meter.error_report_triggered" | "v1.billing.meter.no_meter_found", id: string, errors: ErrorType[]) {
  const count = (e: ErrorType) => e.count ?? e.samples.length;
  const total = errors.reduce((sum, e) => sum + count(e), 0);
  const notification = {
    id,
    object: "v2.core.event",
    type,
    livemode: false,
    created: "2026-01-20T00:00:00.051Z",
    context: null,
    reason: null,
    ...(type === "v1.billing.meter.no_meter_found"
      ? {}
      : { related_object: { id: "mtr_1", type: "billing.meter", url: "/v1/billing/meters/mtr_1" } }),
  };
  fake.v2Events.set(id, {
    ...notification,
    data: {
      developer_message_summary: `There are ${total} invalid events`,
      validation_start: "2026-01-19T23:59:50.000Z",
      validation_end: "2026-01-20T00:00:00.000Z",
      reason: {
        error_count: total,
        error_types: errors.map((e) => ({
          code: e.code,
          error_count: count(e),
          sample_errors: e.samples.map((s) => ({ error_message: s.message, request: s.request })),
        })),
      },
    },
  });
  return notification;
}

async function post(payload: object, secret = METER_SECRET): Promise<Response> {
  const body = JSON.stringify(payload);
  const signature = await ctx.stripe.webhooks.generateTestHeaderStringAsync({ payload: body, secret });
  return handler(new Request("https://app.test/api/billing/webhook", { method: "POST", body, headers: { "stripe-signature": signature } }));
}

async function sendRuns(...ids: string[]) {
  for (const sourceId of ids) await enqueueUsage(ctx, { sourceId, subjectId: "1", value: 3, occurredAt: NOW });
  expect((await reportPendingUsage(ctx)).sent).toBe(ids.length);
  fake.requests.length = 0;
}

const row = async (sourceId: string) =>
  (await ctx.db.select().from(billingUsageReport).where(eq(billingUsageReport.sourceId, sourceId)))[0]!;
const eventRow = async (id: string) =>
  (await ctx.db.select().from(billingWebhookEvent).where(eq(billingWebhookEvent.stripeEventId, id)))[0];

describe("meter error events", () => {
  test("error_report_triggered marks the named rows failed with the reason, and no others", async () => {
    await sendRuns("run_1", "run_2");
    const event = meterErrorEvent("v1.billing.meter.error_report_triggered", "evt_1", [
      { code: "meter_event_customer_not_found", samples: [{ message: "No such customer.", request: { identifier: "test:run_1" } }] },
    ]);

    const res = await post(event);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true, outcome: "processed" });
    expect(await row("run_1")).toMatchObject({ status: "failed", lastError: "meter_event_customer_not_found: No such customer." });
    expect(await row("run_2")).toMatchObject({ status: "sent", lastError: null });
    expect(await eventRow("evt_1")).toMatchObject({ type: event.type, objectId: "mtr_1", processedAt: NOW, lastError: null });
    // The notification has no error details, so the full event is fetched.
    expect(fake.requests.map((r) => `${r.method} ${r.path}`)).toEqual(["GET /v2/core/events/evt_1"]);
  });

  test("no_meter_found, which names no object, does the same", async () => {
    await sendRuns("run_1");
    const res = await post(
      meterErrorEvent("v1.billing.meter.no_meter_found", "evt_2", [
        { code: "no_meter", samples: [{ message: "No meter was found matching event_name x.", request: { identifier: "test:run_1" } }] },
      ])
    );
    expect(res.status).toBe(200);
    expect(await row("run_1")).toMatchObject({ status: "failed", lastError: "no_meter: No meter was found matching event_name x." });
    expect(await eventRow("evt_2")).toMatchObject({ objectId: null, processedAt: NOW });
  });

  test.each([
    ["identifier", (key: string) => ({ identifier: key })],
    ["idempotency_key", (key: string) => ({ id: "", idempotency_key: key })],
  ])("a sample that names the request's idempotency key in %s finds its row", async (_name, request) => {
    // stripe-node documents the field as "The request idempotency key", and one of
    // the examples in the docs has idempotency_key instead of identifier.
    await enqueueUsage(ctx, { sourceId: "run:7", subjectId: "1", value: 3, occurredAt: NOW });
    await reportPendingUsage(ctx);
    const key = fake.requests.find((r) => r.path === "/v1/billing/meter_events")!.idempotencyKey!;
    await post(
      meterErrorEvent("v1.billing.meter.error_report_triggered", "evt_1", [
        { code: "meter_event_invalid_value", samples: [{ message: "Bad value.", request: request(key) }] },
      ])
    );
    expect(await row("run:7")).toMatchObject({ status: "failed", lastError: "meter_event_invalid_value: Bad value." });
  });

  test("a row whose send is still in flight ends as failed, not sent", async () => {
    await enqueueUsage(ctx, { sourceId: "run_1", subjectId: "1", value: 3, occurredAt: NOW });
    const event = meterErrorEvent("v1.billing.meter.error_report_triggered", "evt_1", [
      { code: "archived_meter", samples: [{ message: "Archived.", request: { identifier: "test:run_1" } }] },
    ]);
    // The error event is handled after Stripe took the meter event and before the
    // reporter sees Stripe's 200.
    fake.afterHandling = async (r) => {
      if (r.path === "/v1/billing/meter_events") await post(event);
    };
    await reportPendingUsage(ctx);
    fake.afterHandling = undefined;
    expect(await row("run_1")).toMatchObject({ status: "failed", lastError: "archived_meter: Archived.", leaseId: null });
    expect(await reportPendingUsage(ctx)).toMatchObject({ sent: 0, failed: 0 });
  });

  test("rows that never reached Stripe, and rows already settled, are left alone", async () => {
    await enqueueUsage(ctx, { sourceId: "never_sent", subjectId: "1", value: 3, occurredAt: NOW });
    await enqueueUsage(ctx, { sourceId: "zero", subjectId: "1", value: 0, occurredAt: NOW });
    await post(
      meterErrorEvent("v1.billing.meter.error_report_triggered", "evt_1", [
        {
          code: "meter_event_invalid_value",
          samples: ["never_sent", "zero"].map((id) => ({ message: "Bad value.", request: { identifier: `test:${id}` } })),
        },
      ])
    );
    expect((await row("never_sent")).status).toBe("pending");
    expect((await row("zero")).status).toBe("skipped");
  });

  test("a source id that looks like one of the package's idempotency keys is still found by its own name", async () => {
    await sendRuns("run_1", "context-kit-billing/meter/test:run_1");
    await post(
      meterErrorEvent("v1.billing.meter.error_report_triggered", "evt_1", [
        { code: "archived_meter", samples: [{ message: "x", request: { identifier: "test:context-kit-billing/meter/test:run_1" } }] },
      ])
    );
    expect((await row("run_1")).status).toBe("sent");
    expect((await row("context-kit-billing/meter/test:run_1")).status).toBe("failed");
  });

  test("a report finds a row whose source id was too long and was sent as a hash", async () => {
    const sourceId = "run-".repeat(50);
    await sendRuns(sourceId);
    await post(
      meterErrorEvent("v1.billing.meter.error_report_triggered", "evt_1", [
        { code: "archived_meter", samples: [{ message: "x", request: { identifier: (await row(sourceId)).identifier } }] },
      ])
    );
    expect((await row(sourceId)).status).toBe("failed");
  });

  const meter = (eventName: string) => fake.meters.set("mtr_1", { id: "mtr_1", object: "billing.meter", event_name: eventName });

  test("a report about another app's meter is ignored, without a note", async () => {
    meter("other_credits");
    await sendRuns("run_1");
    const res = await post(
      meterErrorEvent("v1.billing.meter.error_report_triggered", "evt_1", [
        { code: "archived_meter", count: 40, samples: [{ message: "x", request: { identifier: "other:run_1" } }] },
      ])
    );
    expect(await res.json()).toEqual({ received: true, outcome: "ignored" });
    expect((await row("run_1")).status).toBe("sent");
    expect(await eventRow("evt_1")).toMatchObject({ processedAt: NOW, outcome: "ignored", lastError: null });
  });

  test("errors on this app's meter are counted even when every sample names another app", async () => {
    meter(testConfig.overage.meterEventName);
    await sendRuns("run_1");
    const samples = [{ message: "x", request: { identifier: "other:run_1" } }];
    const res = await post(meterErrorEvent("v1.billing.meter.error_report_triggered", "evt_1", [{ code: "archived_meter", count: 40, samples }]));
    expect(await res.json()).toEqual({ received: true, outcome: "processed" });
    expect((await eventRow("evt_1")).lastError).toBe("39 of 40 meter errors match no usage row (archived_meter: 39)");
  });

  test("a no_meter_found report, which covers the whole account, is ignored only when its samples cover every error", async () => {
    const samples = [{ message: "x", request: { identifier: "other:run_1" } }];
    const all = await post(meterErrorEvent("v1.billing.meter.no_meter_found", "evt_all", [{ code: "no_meter", samples }]));
    expect(await all.json()).toEqual({ received: true, outcome: "ignored" });
    expect((await eventRow("evt_all")).lastError).toBeNull();
    const some = await post(meterErrorEvent("v1.billing.meter.no_meter_found", "evt_some", [{ code: "no_meter", count: 3, samples }]));
    expect(await some.json()).toEqual({ received: true, outcome: "processed" });
    expect((await eventRow("evt_some")).lastError).toBe("2 of 3 meter errors match no usage row (no_meter: 2)");
  });

  test("another app's samples next to this app's are not counted as unmatched", async () => {
    await sendRuns("run_1");
    const samples = ["test:run_1", "other:run_1"].map((identifier) => ({ message: "x", request: { identifier } }));
    await post(meterErrorEvent("v1.billing.meter.no_meter_found", "evt_1", [{ code: "no_meter", samples }]));
    expect((await row("run_1")).status).toBe("failed");
    expect((await eventRow("evt_1")).lastError).toBeNull();
  });

  test("errors that match no row are counted on the stored event, since Stripe lists only samples", async () => {
    await sendRuns("run_1");
    const res = await post(
      meterErrorEvent("v1.billing.meter.error_report_triggered", "evt_1", [
        { code: "timestamp_too_far_in_past", count: 5, samples: [{ message: "Too old.", request: { identifier: "test:run_1" } }] },
        { code: "no_meter", samples: [{ message: "?", request: { identifier: "from_another_app" } }] },
      ])
    );
    expect(res.status).toBe(200);
    expect((await row("run_1")).status).toBe("failed");
    expect(await eventRow("evt_1")).toMatchObject({
      processedAt: NOW,
      lastError: "4 of 6 meter errors match no usage row (timestamp_too_far_in_past: 4)",
    });
  });

  test("a repeated delivery is a duplicate", async () => {
    await sendRuns("run_1");
    const event = meterErrorEvent("v1.billing.meter.error_report_triggered", "evt_1", [
      { code: "archived_meter", samples: [{ message: "Archived.", request: { identifier: "test:run_1" } }] },
    ]);
    await post(event);
    fake.requests.length = 0;
    expect(await (await post(event)).json()).toEqual({ received: true, outcome: "duplicate" });
    expect(fake.requests).toHaveLength(0);
  });

  test("when Stripe cannot be read the event stays unprocessed and Stripe retries it", async () => {
    await sendRuns("run_1");
    const event = meterErrorEvent("v1.billing.meter.error_report_triggered", "evt_1", [
      { code: "archived_meter", samples: [{ message: "Archived.", request: { identifier: "test:run_1" } }] },
    ]);
    fake.failNext((r) => r.path.startsWith("/v2/"));
    expect((await post(event)).status).toBe(500);
    expect((await row("run_1")).status).toBe("sent");
    expect((await eventRow("evt_1"))?.processedAt).toBeNull();
    expect((await post(event)).status).toBe(200);
    expect((await row("run_1")).status).toBe("failed");
  });

  test("an event Stripe no longer has is acknowledged", async () => {
    const event = meterErrorEvent("v1.billing.meter.error_report_triggered", "evt_gone", []);
    fake.v2Events.delete("evt_gone");
    expect(await (await post(event)).json()).toEqual({ received: true, outcome: "ignored" });
    expect(await eventRow("evt_gone")).toMatchObject({ processedAt: NOW, lastError: "resource_missing" });
  });

  test("a meter Stripe does not have is not an event it no longer has: the errors are still counted", async () => {
    // No meter "mtr_1" in the fake, and no sample that names this app.
    const samples = [{ message: "x", request: { identifier: "other:run_1" } }];
    const res = await post(meterErrorEvent("v1.billing.meter.error_report_triggered", "evt_1", [{ code: "archived_meter", count: 40, samples }]));
    expect(await res.json()).toEqual({ received: true, outcome: "processed" });
    expect(await eventRow("evt_1")).toMatchObject({ processedAt: NOW, lastError: "39 of 40 meter errors match no usage row (archived_meter: 39)" });
  });

  test.each([
    ["the event", /^\/v2\/core\/events\//],
    ["the meter", /^\/v1\/billing\/meters\//],
  ])("a 404 for %s that does not say it is missing is retried", async (_name, path) => {
    fake.failNext((r) => path.test(r.path), 404, 1, { error: { type: "invalid_request_error", message: "Unrecognized request URL" } });
    const event = meterErrorEvent("v1.billing.meter.error_report_triggered", "evt_1", [{ code: "archived_meter", count: 1, samples: [] }]);
    expect((await post(event)).status).toBe(500);
    expect((await eventRow("evt_1")).processedAt).toBeNull();
  });

  test("another thin event type is stored and ignored without a call to Stripe", async () => {
    const event = { ...meterErrorEvent("v1.billing.meter.error_report_triggered", "evt_1", []), type: "v1.customer.created" };
    expect(await (await post(event)).json()).toEqual({ received: true, outcome: "ignored" });
    expect(fake.requests).toHaveLength(0);
  });
});

describe("one handler, two signing secrets", () => {
  const thin = () => meterErrorEvent("v1.billing.meter.error_report_triggered", "evt_thin", []);
  const snapshot = { id: "evt_snap", object: "event", type: "customer.created", data: { object: { id: "cus_1", object: "customer" } } };

  test("each kind of event is verified with its own secret", async () => {
    expect((await post(thin(), METER_SECRET)).status).toBe(200);
    expect((await post(snapshot, SECRET)).status).toBe(200);
  });

  test("the other destination's secret, or an unknown one, is refused and nothing is stored", async () => {
    for (const [event, secret] of [
      [thin(), SECRET],
      [snapshot, METER_SECRET],
      [thin(), "whsec_unknown"],
    ] as const) {
      expect((await post(event, secret)).status).toBe(400);
    }
    expect(await ctx.db.select().from(billingWebhookEvent)).toHaveLength(0);
  });

  test("a thin event without a configured secret is refused and says which setting is missing", async () => {
    handler = createWebhookHandler(ctx, { secret: SECRET });
    const res = await post(thin(), SECRET);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/meterErrorWebhookSecret/);
  });

  test("a body that is not JSON is refused", async () => {
    const signature = await ctx.stripe.webhooks.generateTestHeaderStringAsync({ payload: "not json", secret: SECRET });
    const res = await handler(new Request("https://app.test/x", { method: "POST", body: "not json", headers: { "stripe-signature": signature } }));
    expect(res.status).toBe(400);
  });
});

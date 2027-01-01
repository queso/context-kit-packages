import {
  createHash,
  createHmac,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { and, eq, gt, inArray, isNotNull, isNull, ne, or } from "drizzle-orm";
import type { PgDatabase } from "drizzle-orm/pg-core";
import { validShop, vault } from "./transport";
import type { Installation, Job, Transaction } from "./index";
import {
  deliveries,
  installations,
  pendingGrants,
  retirements,
} from "./schema/postgres";

type Receipt = typeof deliveries.$inferSelect;
type Payload = Record<string, unknown>;
type Event = { id: string; shop: string; payload: Payload; job: Job | null };
export type Redaction = Job & { shopId: string; cutoff: Date };
type Privacy = (event: Event, tx: Transaction) => Promise<void>;
export type Handlers = {
  dataRequest: Privacy;
  redactCustomer: Privacy;
  redactShop: (
    event: { id: string; boundary: Redaction },
    tx: Transaction,
  ) => Promise<void>;
  uninstall: (event: Event & { job: Job }, tx: Transaction) => Promise<void>;
  scopesChanged?: (
    event: Event & { job: Job; scopes: string[] },
    tx: Transaction,
  ) => Promise<void>;
};
const maxClockSkewMs = 5_000;
const lifecycle = ["app/uninstalled", "shop/redact"] as const;
type LifecycleTopic = (typeof lifecycle)[number];
export type Reconcile = (evidence: {
  id: string;
  topic: LifecycleTopic;
  shop: string;
  shopId: string;
  fingerprint: string;
  previous: NonNullable<Receipt["decision"]>[];
  current: (Job & { installedAt: Date; installationId: string }) | null;
  pending: (Job & { startedAt: Date }) | null;
  retired: Redaction[];
}) => Promise<
  | { outcome: "ignore" }
  | { outcome: "defer" }
  | { outcome: "redact"; generation: string }
  | { outcome: "retire"; generation: string; cutoff: Date }
>;

type Database = PgDatabase<any, any>;
type Lock = <T>(
  shop: string,
  fn: (tx: Transaction, row?: Installation) => Promise<T>,
) => Promise<T>;
const shopWhere = (app: string, shop: string) =>
  and(eq(installations.app, app), eq(installations.shop, shop));
const pendingWhere = (app: string, shop: string) =>
  and(eq(pendingGrants.app, app), eq(pendingGrants.shop, shop));
const receiptWhere = (app: string, id: string) =>
  and(eq(deliveries.app, app), eq(deliveries.id, id));

export function openFence(db: Database, app: string, shop: string) {
  return db
    .select({ id: deliveries.id })
    .from(deliveries)
    .where(
      and(
        eq(deliveries.app, app),
        eq(deliveries.shop, shop),
        // Quarantined receipts retain their encrypted payload and fence.
        or(isNull(deliveries.processedAt), isNotNull(deliveries.payload)),
        inArray(deliveries.topic, lifecycle),
      ),
    )
    .limit(1);
}

function numericId(value: unknown): value is string | number {
  return typeof value === "string"
    ? /^\d+$/.test(value)
    : typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function webhookInbox(
  db: Database,
  app: string,
  secret: string,
  key: Uint8Array,
  locked: Lock,
) {
  const bodyVault = (id: string) =>
    vault<Payload>(key, JSON.stringify([app, "webhook", id]));

  async function receive(request: Request) {
    const header = (name: string) =>
      request.headers.get("x-shopify-" + name) ?? "";
    const bytes = Buffer.from(await request.arrayBuffer());
    const signature = Buffer.from(header("hmac-sha256"));
    const expected = Buffer.from(
      createHmac("sha256", secret).update(bytes).digest("base64"),
    );
    const reject = () => new Response(null, { status: 401 });
    if (
      signature.length !== expected.length ||
      !timingSafeEqual(signature, expected)
    )
      return reject();
    let payload: Payload;
    try {
      payload = JSON.parse(bytes.toString());
      if (!payload || typeof payload !== "object" || Array.isArray(payload))
        return reject();
    } catch {
      return reject();
    }

    const deliveryId = header("webhook-id");
    const shop = header("shop-domain");
    const topic = header("topic");
    if (!deliveryId || !validShop(shop)) return reject();
    let shopId: string | null = null;
    switch (topic) {
      case "app/uninstalled":
        if (payload.myshopify_domain !== shop || !numericId(payload.id))
          return reject();
        shopId = "gid://shopify/Shop/" + payload.id;
        break;
      case "app/scopes_update":
        if (
          !Array.isArray(payload.current) ||
          !payload.current.every((scope) => typeof scope === "string") ||
          !Number.isFinite(Date.parse(String(payload.updated_at))) ||
          !/^gid:\/\/shopify\/Shop\/\d+$/.test(String(payload.shop_id))
        )
          return reject();
        shopId = String(payload.shop_id);
        break;
      case "customers/data_request":
      case "customers/redact":
      case "shop/redact":
        if (payload.shop_domain !== shop || !numericId(payload.shop_id))
          return reject();
        if (
          topic === "customers/data_request" &&
          (!payload.data_request || !payload.customer)
        )
          return reject();
        if (
          topic === "customers/redact" &&
          (!payload.customer ||
            payload.data_request ||
            !Array.isArray(payload.orders_to_redact))
        )
          return reject();
        if (
          topic === "shop/redact" &&
          (payload.customer || payload.data_request || payload.myshopify_domain)
        )
          return reject();
        shopId = "gid://shopify/Shop/" + payload.shop_id;
        break;
      default:
        return reject();
    }
    const id = randomUUID();
    // The receipt itself is the fence. This write touches no token-locked rows.
    await db
      .insert(deliveries)
      .values({
        app,
        id,
        deliveryId,
        topic,
        shop,
        shopId,
        fingerprint: createHash("sha256").update(bytes).digest("hex"),
        payload: bodyVault(id).seal(payload),
      })
      .onConflictDoNothing();
    return new Response(null, { status: 200 });
  }

  async function process(id: string, handlers: Handlers, reconcile: Reconcile) {
    const [receipt] = await db
      .select()
      .from(deliveries)
      .where(receiptWhere(app, id));
    if (!receipt?.payload || receipt.processedAt) return;
    const { shop, shopId, topic, fingerprint } = receipt;
    let payload: Payload | undefined;
    try {
      payload = bodyVault(id).open(receipt.payload);
    } catch {
      // Quarantine below under the same lock as successful processing.
      payload = undefined;
    }
    const isLifecycle = topic === "app/uninstalled" || topic === "shop/redact";
    const matchingRetirements = shopId
      ? and(
          eq(retirements.app, app),
          eq(retirements.shop, shop),
          eq(retirements.shopId, shopId),
        )
      : undefined;

    // Snapshot before reconciliation. It may involve remote I/O, so it runs outside
    // the token lock. Revalidate the chosen generation before applying a decision.
    let decision: Awaited<ReturnType<Reconcile>> | undefined;
    let expectedPending: string | undefined;
    if (payload && isLifecycle && shopId) {
      const [[row], [pending], retired, seen] = await Promise.all([
        db.select().from(installations).where(shopWhere(app, shop)),
        db.select().from(pendingGrants).where(pendingWhere(app, shop)),
        db.select().from(retirements).where(matchingRetirements),
        db
          .select({ decision: deliveries.decision })
          .from(deliveries)
          .where(
            and(
              eq(deliveries.app, app),
              eq(deliveries.shop, shop),
              eq(deliveries.topic, topic),
              eq(deliveries.fingerprint, fingerprint),
              ne(deliveries.id, id),
            ),
          ),
      ]);
      const matchingPending =
        !row || row.shopId === shopId ? pending : undefined;
      expectedPending = matchingPending?.generation;
      decision = await reconcile({
        id,
        topic,
        shop,
        shopId,
        fingerprint,
        previous: seen.flatMap(({ decision }) => (decision ? [decision] : [])),
        current:
          row?.shopId === shopId && row.status !== "uninstalled"
            ? {
                shop,
                tenant: row.tenant,
                generation: row.generation,
                installedAt: row.installedAt,
                installationId: row.installationId,
              }
            : null,
        pending: matchingPending
          ? {
              shop,
              tenant: matchingPending.tenant,
              generation: matchingPending.generation,
              startedAt: matchingPending.startedAt,
            }
          : null,
        retired: retired.map(({ tenant, generation, cutoff }) => ({
          shop,
          shopId,
          tenant,
          generation,
          cutoff,
        })),
      });
      if (decision.outcome === "defer") return;
    }

    await locked(shop, async (tx, row) => {
      const [pendingReceipt] = await tx
        .select()
        .from(deliveries)
        .where(receiptWhere(app, id));
      if (
        !pendingReceipt ||
        pendingReceipt.processedAt ||
        pendingReceipt.payload !== receipt.payload
      )
        return;
      const quarantine = async (outcome: "undecryptable" | "invalidDecision") => {
        await tx
          .update(deliveries)
          .set({ decision: { outcome }, processedAt: new Date() })
          .where(receiptWhere(app, id));
      };
      if (!payload) return quarantine("undecryptable");
      const complete = async (outcome: string, generation?: string) => {
        await tx
          .update(deliveries)
          .set({
            decision: { outcome, generation },
            processedAt: new Date(),
            payload: null,
          })
          .where(receiptWhere(app, id));
      };
      const job =
        row && (!shopId || row.shopId === shopId)
          ? { shop, tenant: row.tenant, generation: row.generation }
          : null;
      const event = { id, shop, payload, job };

      if (decision && shopId) {
        if (decision.outcome === "ignore") return complete("ignore");
        if (decision.outcome === "defer") return;
        if (decision.outcome === "redact" && topic !== "shop/redact")
          return quarantine("invalidDecision");
        const { generation } = decision;
        const boundaryWhere = and(
          matchingRetirements,
          eq(retirements.generation, generation),
        );
        let [boundary] = await tx
          .select()
          .from(retirements)
          .where(boundaryWhere);
        if (decision.outcome === "retire" && !boundary) {
          const { cutoff } = decision;
          const [pending] = await tx
            .select()
            .from(pendingGrants)
            .where(pendingWhere(app, shop));
          const now = Date.now();
          if (
            !(cutoff instanceof Date) ||
            !Number.isFinite(cutoff.getTime()) ||
            cutoff.getTime() > now + maxClockSkewMs ||
            (row && row.shopId !== shopId) ||
            pending?.generation !== expectedPending
          )
            return quarantine("invalidDecision");
          if (
            pending?.generation === generation &&
            (!job || row?.status === "uninstalled")
          ) {
            if (cutoff < pending.startedAt)
              return quarantine("invalidDecision");
            if (cutoff.getTime() > now) return;
            await tx.delete(pendingGrants).where(pendingWhere(app, shop));
            return complete("discardPending", generation);
          }
          if (
            !row ||
            !job ||
            job.generation !== generation ||
            cutoff < row.installedAt
          )
            return quarantine("invalidDecision");
          if (cutoff.getTime() > now) return;
          [boundary] = await tx
            .insert(retirements)
            .values({ app, shopId, ...job, cutoff })
            .returning();
          await tx
            .update(installations)
            .set({ status: "uninstalled", credentials: null, scopes: [] })
            .where(shopWhere(app, shop));
          if (pending && pending.startedAt <= cutoff)
            await tx.delete(pendingGrants).where(pendingWhere(app, shop));
          await handlers.uninstall({ ...event, job }, tx);
        }
        if (!boundary) return quarantine("invalidDecision");
        if (topic === "shop/redact" && !boundary.redactionQueuedAt) {
          const { tenant, cutoff } = boundary;
          await handlers.redactShop(
            { id, boundary: { shop, shopId, tenant, generation, cutoff } },
            tx,
          );
          await tx
            .update(retirements)
            .set({ redactionQueuedAt: new Date() })
            .where(boundaryWhere);
        }
        return complete(
          topic === "shop/redact" ? "redact" : "retire",
          generation,
        );
      }

      if (topic === "app/scopes_update") {
        const scopesAt = new Date(String(payload.updated_at));
        if (
          row?.status === "active" &&
          job &&
          (payload.admin_graphql_api_id == null ||
            payload.admin_graphql_api_id === row.installationId) &&
          scopesAt > row.scopesAt &&
          scopesAt > row.installedAt
        ) {
          const scopes = payload.current as string[];
          await tx
            .update(installations)
            .set({ scopes, scopesAt })
            .where(shopWhere(app, shop));
          await handlers.scopesChanged?.({ ...event, job, scopes }, tx);
        }
      } else if (topic === "customers/data_request") {
        await handlers.dataRequest(event, tx);
      } else if (topic === "customers/redact") {
        await handlers.redactCustomer(event, tx);
      }
      await complete("processed", job?.generation);
    });
  }

  async function pending(
    limit = 100,
    after?: { receivedAt: Date; id: string },
  ) {
    const rows = await db
      .select({ id: deliveries.id, receivedAt: deliveries.receivedAt })
      .from(deliveries)
      .where(
        and(
          eq(deliveries.app, app),
          isNull(deliveries.processedAt),
          after &&
            or(
              gt(deliveries.receivedAt, after.receivedAt),
              and(
                eq(deliveries.receivedAt, after.receivedAt),
                gt(deliveries.id, after.id),
              ),
            ),
        ),
      )
      .orderBy(deliveries.receivedAt, deliveries.id)
      .limit(limit);
    return rows;
  }

  return { receive, process, pending };
}

import { createHmac, timingSafeEqual } from "node:crypto";
import { validShop } from "./transport";
import type { SQL } from "drizzle-orm";
import type { Installation, Job, Transaction } from "./index";
import { deliveries, installations } from "./schema/postgres";

type Event = {
  id: string;
  shop: string;
  payload: Record<string, unknown>;
  job: Job | null;
};
type Privacy = (event: Event, tx: Transaction) => Promise<void>;
export type Handlers = {
  dataRequest: Privacy;
  redactCustomer: Privacy;
  redactShop: Privacy;
  uninstall: (event: Event & { job: Job }, tx: Transaction) => Promise<void>;
  scopesChanged?: (
    event: Event & { job: Job; scopes: string[] },
    tx: Transaction,
  ) => Promise<void>;
};
type Lock = (
  shop: string,
  fn: (
    tx: Transaction,
    app: string,
    where: SQL,
    row?: Installation,
  ) => Promise<Response>,
) => Promise<Response>;

export async function receive(
  request: Request,
  secret: string,
  locked: Lock,
  handlers: Handlers,
) {
  const header = (name: string) =>
    request.headers.get("x-shopify-" + name) ?? "";
  const bytes = Buffer.from(await request.arrayBuffer());
  const signature = Buffer.from(header("hmac-sha256"));
  const expected = Buffer.from(
    createHmac("sha256", secret).update(bytes).digest("base64"),
  );
  const reject = () => new Response(null, { status: 401 });
  const ok = () => new Response(null, { status: 200 });
  if (
    signature.length !== expected.length ||
    !timingSafeEqual(signature, expected) ||
    bytes[0] !== 123
  )
    return reject();
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(bytes.toString());
  } catch {
    return reject();
  }
  const id = header("webhook-id"),
    shop = header("shop-domain"),
    topic = header("topic");
  if (!id || !validShop(shop)) return reject();
  // Classic HMAC authenticates the body only. Check signed identifiers before routing.
  const uninstall = topic === "app/uninstalled";
  const update = topic === "app/scopes_update";
  const triggered = Date.parse(header("triggered-at"));
  if (uninstall) {
    if (payload.myshopify_domain !== shop || !Number.isFinite(triggered))
      return reject();
  } else if (update) {
    if (
      !Array.isArray(payload.current) ||
      !payload.current.every((s) => typeof s === "string") ||
      !Number.isFinite(Date.parse(String(payload.updated_at)))
    )
      return reject();
  } else {
    if (payload.shop_domain !== shop || !payload.shop_id) return reject();
    if (topic === "customers/data_request") {
      if (!payload.data_request || !payload.customer) return reject();
    } else if (topic === "customers/redact") {
      if (
        !payload.customer ||
        payload.data_request ||
        !Array.isArray(payload.orders_to_redact)
      )
        return reject();
    } else if (
      topic !== "shop/redact" ||
      payload.customer ||
      payload.data_request
    )
      return reject();
  }
  const shopId = update
    ? payload.shop_id
    : `gid://shopify/Shop/${uninstall ? payload.id : payload.shop_id}`;
  return locked(shop, async (tx, app, where, row) => {
    if (row && row.shopId !== shopId) return reject();
    const inserted = await tx
      .insert(deliveries)
      .values({ id, app })
      .onConflictDoNothing()
      .returning();
    if (!inserted.length) return ok();
    const job = row
      ? { shop, tenant: row.tenant, generation: row.generation }
      : null;
    const event = { id, shop, payload, job };
    if (uninstall || update) {
      if (!row || !job || row.status === "uninstalled") return ok();
      if (uninstall) {
        if (triggered < row.installedAt.getTime()) return ok();
        await tx
          .update(installations)
          .set({ status: "uninstalled", credentials: null, scopes: [] })
          .where(where);
        await handlers.uninstall({ ...event, job }, tx);
      } else {
        const scopesAt = new Date(String(payload.updated_at));
        if (
          payload.admin_graphql_api_id !== row.installationId ||
          scopesAt <= row.scopesAt
        )
          return ok();
        const scopes = payload.current as string[];
        await tx.update(installations).set({ scopes, scopesAt }).where(where);
        await handlers.scopesChanged?.({ ...event, job, scopes }, tx);
      }
    } else if (topic === "customers/data_request")
      await handlers.dataRequest(event, tx);
    else if (topic === "customers/redact")
      await handlers.redactCustomer(event, tx);
    else {
      // A missed uninstall must not suppress deletion. Protect a later reinstall
      // from a delayed delivery and cancel work if the grant still looks active.
      if (row && job && row.status !== "uninstalled") {
        if (!Number.isFinite(triggered))
          throw new Error("Missing shop/redact trigger time");
        if (triggered < row.installedAt.getTime()) return ok();
        await handlers.uninstall({ ...event, job }, tx);
      }
      await handlers.redactShop(event, tx);
      if (row) await tx.delete(installations).where(where);
    }
    return ok();
  });
}

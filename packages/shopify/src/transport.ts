import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export type Config = {
  clientId: string;
  secret: string;
  key: Uint8Array;
  apiVersion: string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
};

export class ShopifyError extends Error {
  constructor(
    public readonly code:
      | "invalid"
      | "inactive"
      | "temporary"
      | "malformed"
      | "undecryptable"
      | "revoked"
      | "denied"
      | "graphql"
      | "configuration"
      | "grant_recovery",
    public readonly errors: {
      message: string;
      path?: unknown;
      extensions?: { code?: string };
    }[] = [],
  ) {
    super(`Shopify: ${code}`);
  }
}

export function validShop(shop: string) {
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/.test(shop);
}

export function validate(shop: string) {
  if (!validShop(shop)) throw new ShopifyError("invalid");
}

type Tokens = { access: string; refresh: string };
export function vault<Value = Tokens>(key: Uint8Array, binding: string) {
  return {
    seal(tokens: Value) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(Buffer.from(binding));
      const body = Buffer.concat([
        cipher.update(JSON.stringify(tokens)),
        cipher.final(),
      ]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
    },
    open(value: string): Value {
      try {
        const data = Buffer.from(value, "base64");
        const cipher = createDecipheriv(
          "aes-256-gcm",
          key,
          data.subarray(0, 12),
        );
        cipher.setAAD(Buffer.from(binding));
        cipher.setAuthTag(data.subarray(12, 28));
        return JSON.parse(
          Buffer.concat([
            cipher.update(data.subarray(28)),
            cipher.final(),
          ]).toString(),
        );
      } catch {
        throw new ShopifyError("undecryptable");
      }
    },
  };
}

export function transport(config: Config, shop: string) {
  validate(shop);
  async function post(path: string, payload: unknown, access?: string) {
    let response: Response;
    try {
      response = await (config.fetch ?? fetch)(
        `https://${shop}/admin/${path}`,
        {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(10000),
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            ...(access ? { "X-Shopify-Access-Token": access } : {}),
          },
          body: JSON.stringify(payload),
        },
      );
    } catch {
      throw new ShopifyError("temporary");
    }
    const body = (await response.json().catch((error) => {
      if (response.ok && !(error instanceof SyntaxError))
        throw new ShopifyError("temporary");
      return null;
    })) as any;
    if (response.status >= 500 || [408, 429].includes(response.status))
      throw new ShopifyError("temporary");
    if (!response.ok) {
      if (
        [400, 401].includes(response.status) &&
        body?.error === "invalid_grant"
      )
        throw new ShopifyError("revoked");
      throw new ShopifyError(response.status === 400 ? "invalid" : "denied");
    }
    if (!body || typeof body !== "object" || Array.isArray(body))
      throw new ShopifyError("malformed");
    return body;
  }
  return {
    async token(params: Record<string, string>) {
      const now = Date.now();
      const t = await post("oauth/access_token", {
        client_id: config.clientId,
        client_secret: config.secret,
        ...params,
      });
      if (
        typeof t.access_token !== "string" ||
        !t.access_token ||
        typeof t.refresh_token !== "string" ||
        !t.refresh_token ||
        !Number.isSafeInteger(t.expires_in) ||
        t.expires_in <= 0 ||
        !Number.isSafeInteger(t.refresh_token_expires_in) ||
        t.refresh_token_expires_in <= 0
      )
        throw new ShopifyError("configuration");
      return {
        tokens: { access: t.access_token, refresh: t.refresh_token },
        expires: new Date(now + t.expires_in * 1000),
        refreshExpires: new Date(now + t.refresh_token_expires_in * 1000),
      };
    },
    async query<T>(
      access: string,
      query: string,
      variables?: Record<string, unknown>,
    ): Promise<T> {
      const result = await post(
        `api/${config.apiVersion}/graphql.json`,
        { query, variables },
        access,
      );
      if (typeof result.errors === "string")
        throw new ShopifyError("graphql", [{ message: result.errors }]);
      if (Array.isArray(result.errors) && result.errors.length) {
        const codes = result.errors.map((e: any) => e.extensions?.code);
        throw new ShopifyError(
          codes.includes("ACCESS_DENIED")
            ? "denied"
            : codes.includes("THROTTLED") || codes.includes("INTERNAL_SERVER_ERROR")
              ? "temporary"
              : "graphql",
          result.errors,
        );
      }
      if (result.data == null) throw new ShopifyError("graphql");
      return result.data;
    },
  };
}

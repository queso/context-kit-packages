import { createHash } from "node:crypto";
import { OFREPApi } from "@openfeature/ofrep-core";
import { type EvaluationContext, OpenFeature } from "@openfeature/server-sdk";
import { CachedProvider, type ReadValues } from "./cached-provider.js";
import { type CheckedList, type FlagList, type FlagValue, isAllowed, valuesIn } from "./core.js";

export type { FlagDefinition, FlagList, FlagValue } from "./core.js";

export interface FlagOptions {
  /** The relay. Without it every flag has its default and nothing is requested. */
  url?: string | undefined;
  apiKey?: string | undefined;
  /** The longest a request waits for a first value. Default 200. */
  coldStartMs?: number;
  /** How often values are read again in the background. Default 10 seconds. */
  refreshMs?: number;
  log?: (message: string) => void;
}

export interface Flags<T extends FlagList> {
  /** Never rejects for a flag of the list. `context` holds what the rules look at, for example `{ tenant }`. */
  get<K extends keyof T & string>(flag: K, context?: Record<string, string>): Promise<FlagValue<T[K]>>;
  /**
   * A GET handler for the app's own browser code. It answers the flags marked `browser: true` as one
   * JSON object, and says nothing about the others. `context` gives the rules their input. It runs on
   * the server, so take it from the session and not from what the browser claims.
   */
  browserHandler(
    context?: (request: Request) => Record<string, string> | Promise<Record<string, string>>,
  ): (request: Request) => Promise<Response>;
  close(): Promise<void>;
}

/** The longest one read in the background may take. */
const BACKGROUND_MS = 2000;

export function createFlags<const T extends FlagList>(list: T & CheckedList<T>, options: FlagOptions = {}): Flags<T> {
  // OpenFeature keeps its providers on globalThis. The domain is the setup itself, so every copy of
  // the calling module (Next.js bundles each route alone) finds the provider and cache of the first.
  // The key is part of it as a hash, because everything on globalThis can read the name.
  const { url, apiKey } = options;
  if (!url) return defaults(list);
  const key = createHash("sha256")
    .update(apiKey ?? "")
    .digest("hex");
  const domain = `flags:${url}:${key}:${JSON.stringify(list)}`;
  if (!isRegistered(domain)) {
    OpenFeature.setProvider(
      domain,
      new CachedProvider(relay(url, apiKey), list, {
        coldStartMs: options.coldStartMs ?? 200,
        refreshMs: options.refreshMs ?? 10_000,
        log: options.log ?? ((message) => console.warn(message)),
      }),
    );
  }
  // Kept for close(): by then the domain can have a newer provider.
  const provider = OpenFeature.getProvider(domain);
  const client = OpenFeature.getClient(domain);
  return withBrowserHandler(list, {
    async get(flag, context = {}) {
      const definition = list[flag] as FlagList[string];
      // Rules need a targeting key on some servers. We never target one user, so it is always the same,
      // also when the caller passes one: each different context costs a request of its own.
      const evaluation: EvaluationContext = { ...context, targetingKey: "server" };
      const value =
        typeof definition.default === "boolean"
          ? await client.getBooleanValue(flag, definition.default, evaluation)
          : await client.getStringValue(flag, definition.default, evaluation);
      return (isAllowed(definition, value) ? value : definition.default) as FlagValue<T[typeof flag]>;
    },
    close: () => provider.onClose?.() ?? Promise.resolve(),
  });
}

/** Without a relay. OpenFeature is left out, because the app may have a provider of its own there. */
function defaults<T extends FlagList>(list: T): Flags<T> {
  return withBrowserHandler(list, {
    get: async (flag) => (list[flag] as FlagList[string]).default as FlagValue<T[typeof flag]>,
    close: () => Promise.resolve(),
  });
}

function withBrowserHandler<T extends FlagList>(list: T, flags: Omit<Flags<T>, "browserHandler">): Flags<T> {
  const names = Object.keys(list).filter((flag) => list[flag]!.browser === true);
  return {
    ...flags,
    browserHandler:
      (contextOf = () => ({})) =>
      async (request) => {
        const context = await contextOf(request);
        const values = await Promise.all(names.map(async (flag) => [flag, await flags.get(flag, context)]));
        const body = JSON.stringify(Object.fromEntries(values));
        // Over this answer alone. The server's own ETag would show when a hidden flag changes.
        const etag = `"${createHash("sha256").update(body).digest("base64url")}"`;
        // no-cache lets the browser keep the answer, and makes it ask each time if it still holds.
        const headers = { "Cache-Control": "private, no-cache", ETag: etag };
        const known = (request.headers.get("If-None-Match") ?? "")
          .split(",")
          .map((tag) => tag.trim().replace(/^W\//, ""));
        if (known.includes(etag)) return new Response(null, { status: 304, headers });
        return new Response(body, { headers: { ...headers, "Content-Type": "application/json" } });
      },
  };
}

function isRegistered(domain: string): boolean {
  // Not instanceof, because another copy of this module has its own class.
  const provider = OpenFeature.getProvider(domain) as Partial<CachedProvider>;
  return provider.metadata?.name === "Cached flags" && !provider.closed;
}

/** Reads all values in one OFREP request, which any OFREP server answers. */
function relay(baseUrl: string, apiKey: string | undefined): ReadValues {
  const api = new OFREPApi(
    { baseUrl, ...(apiKey ? { headers: [["X-API-Key", apiKey]] as [string, string][] } : {}) },
    // No redirects, they would carry the key to another host.
    // OFREPApi's own timeout stops counting when the headers arrive. This one covers the body too.
    ((input, init) =>
      fetch(input, { ...init, redirect: "error", signal: AbortSignal.timeout(BACKGROUND_MS) })) as typeof fetch,
  );
  return async (context, etag) => {
    const answer = await api.postBulkEvaluateFlags({ context }, etag);
    if (answer.httpStatus === 304 && etag !== undefined) return "unchanged";
    const values = valuesIn(answer.value);
    if (values === undefined) throw new Error("not an OFREP bulk answer");
    return { values, etag: answer.httpResponse?.headers.get("ETag") ?? undefined };
  };
}

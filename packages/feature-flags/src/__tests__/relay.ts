// A stand-in for the relay whose failures can be switched while it runs.
export type Mode =
  | "ok"
  | "304"
  | "hang"
  | "slow"
  | "hang-after-headers"
  | "html"
  | "not-json"
  | "wrong-shape"
  | "500"
  | "401"
  | "empty-file";

export function startRelay(values: Record<string, unknown>, port = 0) {
  const state = { mode: "ok" as Mode, values, requests: 0, unchanged: 0, slowMs: 150, etags: true };
  const server = Bun.serve({
    port,
    hostname: "127.0.0.1",
    idleTimeout: 30,
    async fetch(request) {
      state.requests++;
      const json = (body: unknown, status = 200) => Response.json(body, { status });
      switch (state.mode) {
        case "hang":
          return new Promise<Response>(() => {});
        case "slow":
          await Bun.sleep(state.slowMs);
          break;
        case "hang-after-headers":
          return new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode('{"flags":[')) }), {
            headers: { "content-type": "application/json" },
          });
        case "html":
          return new Response("<html>502</html>", { headers: { "content-type": "text/html" } });
        case "not-json":
          return new Response("{oops", { headers: { "content-type": "application/json" } });
        case "wrong-shape":
          return json(["what"]);
        case "304":
          return new Response(null, { status: 304 });
        case "500":
          return json({ message: "boom" }, 500);
        case "401":
          return json({ message: "no key" }, 401);
      }
      if (state.mode === "empty-file") return json({ flags: [] });
      const { context } = (await request.json()) as { context: { tenant?: string } };
      const body = JSON.stringify({
        flags: Object.entries(state.values).map(([key, value]) => {
          const tenants = value !== null && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
          return {
            key,
            value: tenants ? (tenants[context.tenant ?? ""] ?? tenants["*"]) : value,
            reason: "STATIC",
            variant: "v",
          };
        }),
      });
      if (!state.etags) return new Response(body, { headers: { "Content-Type": "application/json" } });
      const headers = { "Content-Type": "application/json", ETag: `"${body.length}-${Bun.hash(body)}"` };
      if (request.headers.get("If-None-Match") !== headers.ETag) return new Response(body, { headers });
      state.unchanged++;
      return new Response(null, { status: 304, headers });
    },
  });
  return { state, url: `http://127.0.0.1:${server.port}`, port: server.port!, stop: () => server.stop(true) };
}

import { afterEach, expect, test } from "bun:test";
import { createFlags } from "../index.js";
import { startRelay } from "./relay.js";

const list = {
  "new-page": { default: false, browser: true },
  "mail-sender": { values: ["smtp", "api"], default: "smtp" },
  theme: { values: ["old", "new"], default: "old", browser: true },
  secret: { default: false, browser: false },
} as const;
const cleanup: (() => unknown)[] = [];
afterEach(() => {
  for (const f of cleanup.splice(0)) void f();
});

function setup() {
  const relay = startRelay({
    "new-page": true,
    "mail-sender": "api",
    theme: { "tenant-a": "new", "*": "old" },
    secret: true,
    "not-in-the-list": true,
  });
  const flags = createFlags(list, { url: relay.url, refreshMs: 20 });
  cleanup.push(flags.close, relay.stop);
  return { relay, flags };
}
const ask = (handler: (request: Request) => Promise<Response>, headers: Record<string, string> = {}) =>
  handler(new Request("http://app.test/api/flags", { headers }));

test("the browser gets the flags marked for it, and no trace of the others", async () => {
  const answer = await ask(setup().flags.browserHandler());
  expect(answer.status).toBe(200);
  expect(await answer.text()).toBe('{"new-page":true,"theme":"old"}');
  expect([...answer.headers.keys()].sort()).toEqual(["cache-control", "content-type", "etag"]);
  expect(answer.headers.get("Cache-Control")).toBe("private, no-cache");
});

test("304 for the same answer, and the flip of a hidden flag does not show", async () => {
  const { relay, flags } = setup();
  const handler = flags.browserHandler();
  const etag = (await ask(handler)).headers.get("ETag")!;
  relay.state.values["mail-sender"] = "smtp";
  relay.state.values.secret = false;
  while ((await flags.get("mail-sender")) !== "smtp") await Bun.sleep(5);
  for (const sent of [etag, `W/${etag}`, `"other", ${etag}`]) {
    const answer = await ask(handler, { "If-None-Match": sent });
    expect(answer.status).toBe(304);
    expect(await answer.text()).toBe("");
    expect(answer.headers.get("ETag")).toBe(etag);
  }
  relay.state.values["new-page"] = false;
  while (await flags.get("new-page")) await Bun.sleep(5);
  const flipped = await ask(handler, { "If-None-Match": etag });
  expect(flipped.status).toBe(200);
  expect(flipped.headers.get("ETag")).not.toBe(etag);
  expect(await flipped.json()).toEqual({ "new-page": false, theme: "old" });
});

test("the app gives the context for the rules", async () => {
  const { flags } = setup();
  const handler = flags.browserHandler(async (request) => ({ tenant: request.headers.get("x-session") ?? "" }));
  expect(await (await ask(handler, { "x-session": "tenant-a" })).json()).toEqual({ "new-page": true, theme: "new" });
  expect(await (await ask(handler)).json()).toEqual({ "new-page": true, theme: "old" });
});

test("without a flag server, and with no browser flags at all", async () => {
  expect(await (await ask(createFlags(list, {}).browserHandler())).json()).toEqual({ "new-page": false, theme: "old" });
  expect(await (await ask(createFlags({ secret: { default: true } }).browserHandler())).json()).toEqual({});
});

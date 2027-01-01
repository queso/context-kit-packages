import { afterEach, describe, expect, test } from "bun:test";
import { InMemoryProvider, OpenFeature } from "@openfeature/server-sdk";
import { createFlags } from "../index.js";
import { type Mode, startRelay } from "./relay.js";

const list = {
  "mail-sender": { values: ["smtp", "api"], default: "smtp" },
  "new-page": { default: false },
} as const;
const LIMIT = 200;
const MARGIN = 60; // timers on a busy machine
const FROM_MEMORY = 50; // far below LIMIT, so a second wait still fails the test
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const f of cleanup.splice(0)) f();
});

function setup(options: { refreshMs?: number; url?: string } = {}) {
  const relay = startRelay({ "mail-sender": { "tenant-a": "api", "*": "smtp" }, "new-page": true });
  const problems: string[] = [];
  const flags = createFlags(list, {
    url: options.url ?? relay.url,
    refreshMs: options.refreshMs ?? 60_000,
    log: (m) => problems.push(m),
  });
  cleanup.push(() => {
    flags.close();
    relay.stop();
  });
  return { relay, flags, problems };
}
async function timed<T>(f: () => Promise<T>) {
  const start = performance.now();
  return { value: await f(), ms: performance.now() - start };
}
const until = async (f: () => Promise<boolean>) => {
  for (let i = 0; i < 100; i++) {
    if (await f()) return;
    await Bun.sleep(20);
  }
  throw new Error("did not happen within 2 s");
};

test("reads the value for each tenant and the on/off flag", async () => {
  const { flags } = setup();
  expect(await flags.get("mail-sender", { tenant: "tenant-a" })).toBe("api");
  expect(await flags.get("mail-sender", { tenant: "tenant-b" })).toBe("smtp");
  expect(await flags.get("new-page")).toBe(true);
});

describe("cold start: the default from the code, within the limit, and no second wait", () => {
  // A 304 to a request without an ETag says nothing, so it is a failure too.
  for (const mode of ["hang", "hang-after-headers", "html", "not-json", "wrong-shape", "500", "401", "304"] as Mode[]) {
    test(mode, async () => {
      const { relay, flags } = setup();
      relay.state.mode = mode;
      const first = await timed(() => flags.get("mail-sender", { tenant: "tenant-a" }));
      expect(first.value).toBe("smtp");
      expect(first.ms).toBeLessThan(LIMIT + MARGIN);
      for (const read of [
        () => flags.get("mail-sender", { tenant: "tenant-a" }),
        () => flags.get("new-page"), // another flag, another context
        () => flags.get("mail-sender", { tenant: "never-seen" }),
      ] as (() => Promise<unknown>)[])
        expect((await timed(read)).ms).toBeLessThan(FROM_MEMORY);
    });
  }
  test("relay down (connection refused)", async () => {
    const { flags } = setup({ url: "http://127.0.0.1:1" });
    const first = await timed(() => flags.get("mail-sender", { tenant: "tenant-a" }));
    expect(first.value).toBe("smtp");
    expect(first.ms).toBeLessThan(LIMIT + MARGIN);
    expect((await timed(() => flags.get("new-page"))).ms).toBeLessThan(FROM_MEMORY);
  });
  test("many requests at once still wait one limit, not one after the other", async () => {
    const { relay, flags } = setup();
    relay.state.mode = "hang";
    const all = await timed(() =>
      Promise.all(Array.from({ length: 200 }, (_, i) => flags.get("mail-sender", { tenant: `s${i}` }))),
    );
    expect(all.ms).toBeLessThan(LIMIT + MARGIN);
    expect(new Set(all.value)).toEqual(new Set(["smtp"]));
  });
});

describe("after a good read: every failure keeps the last good value, with no wait", () => {
  for (const mode of [
    "hang",
    "slow",
    "hang-after-headers",
    "html",
    "not-json",
    "wrong-shape",
    "500",
    "401",
    "empty-file",
  ] as Mode[]) {
    test(mode, async () => {
      const { relay, flags } = setup({ refreshMs: 20 });
      expect(await flags.get("mail-sender", { tenant: "tenant-a" })).toBe("api");
      relay.state.mode = mode;
      const seen = relay.state.requests;
      await until(async () => relay.state.requests > seen);
      await Bun.sleep(60);
      const read = await timed(() => flags.get("mail-sender", { tenant: "tenant-a" }));
      expect(read.value).toBe("api");
      expect(read.ms).toBeLessThan(FROM_MEMORY);
    });
  }
});

test("a slow relay that answers inside the limit is waited for", async () => {
  const { relay, flags } = setup();
  relay.state.mode = "slow";
  relay.state.slowMs = 80;
  expect(await flags.get("mail-sender", { tenant: "tenant-a" })).toBe("api");
});

test("a relay slower than the limit: default first, its value once it has arrived", async () => {
  const { relay, flags } = setup();
  relay.state.mode = "slow";
  relay.state.slowMs = 400;
  expect(await flags.get("mail-sender", { tenant: "tenant-a" })).toBe("smtp");
  await until(async () => (await flags.get("mail-sender", { tenant: "tenant-a" })) === "api");
});

for (const mode of ["hang", "hang-after-headers"] as Mode[])
  test(`a relay that comes back is picked up without a restart: ${mode}`, async () => {
    const { relay, flags, problems } = setup({ refreshMs: 30 });
    relay.state.mode = mode;
    expect(await flags.get("mail-sender", { tenant: "tenant-a" })).toBe("smtp");
    relay.state.mode = "ok";
    // The hanging request holds its place until the background limit of 2 s ends it.
    for (let i = 0; i < 150 && (await flags.get("mail-sender", { tenant: "tenant-a" })) !== "api"; i++)
      await Bun.sleep(20);
    expect(await flags.get("mail-sender", { tenant: "tenant-a" })).toBe("api");
    expect(problems.filter((p) => p.includes("cannot be read"))).toHaveLength(1); // not one line for each poll
    await Bun.sleep(100);
    expect(problems.filter((p) => p.includes("answers again"))).toHaveLength(1);
  });

test("a flip arrives in an idle app, with no read in between", async () => {
  const { relay, flags } = setup({ refreshMs: 30 });
  expect(await flags.get("new-page")).toBe(true);
  relay.state.values["new-page"] = false;
  await Bun.sleep(150);
  expect(await flags.get("new-page")).toBe(false);
});

test("unknown flag: the default, and one log line that names it", async () => {
  const { relay, flags, problems } = setup({ refreshMs: 20 });
  delete relay.state.values["new-page"];
  expect(await flags.get("new-page")).toBe(false);
  await Bun.sleep(100);
  expect(problems.filter((p) => p.includes("new-page"))).toHaveLength(1);
});

test("wrong type or a value outside the list: the default when cold, the last good value after that", async () => {
  const { relay, flags, problems } = setup({ refreshMs: 20 });
  relay.state.values["new-page"] = "true"; // text, not on/off
  relay.state.values["mail-sender"] = "apy";
  expect(await flags.get("new-page")).toBe(false);
  expect(await flags.get("mail-sender")).toBe("smtp");
  expect(problems.some((p) => p.includes("apy"))).toBe(true);
  relay.state.values["mail-sender"] = "api";
  await until(async () => (await flags.get("mail-sender")) === "api");
  relay.state.values["mail-sender"] = 1;
  await Bun.sleep(100);
  expect(await flags.get("mail-sender")).toBe("api");
});

test("no URL: defaults, no request, no wait", async () => {
  const flags = createFlags(list, {});
  expect(await flags.get("mail-sender", { tenant: "tenant-a" })).toBe("smtp");
  expect(await flags.get("new-page")).toBe(false);
});

test("two copies of the module in one process share one cache (Next.js bundles each route alone)", async () => {
  const { relay, flags } = setup();
  await flags.get("new-page");
  const seen = relay.state.requests;
  const copy = "../index.js?copy"; // Bun loads this as a module of its own
  const { createFlags: createFromCopy } = (await import(copy)) as typeof import("../index.js");
  expect(createFromCopy).not.toBe(createFlags);
  const second = createFromCopy(list, { url: relay.url, refreshMs: 60_000 });
  expect(await second.get("new-page")).toBe(true);
  expect(relay.state.requests).toBe(seen);
});

test("an optional flag that is missing from the file is not a problem, a wrong value is", async () => {
  const relay = startRelay({});
  const problems: string[] = [];
  const flags = createFlags(
    { extra: { default: true, optional: true } },
    { url: relay.url, refreshMs: 20, log: (m) => problems.push(m) },
  );
  cleanup.push(() => {
    void flags.close();
    relay.stop();
  });
  expect(await flags.get("extra")).toBe(true);
  await Bun.sleep(80);
  expect(problems).toEqual([]);
  relay.state.values.extra = "off";
  await until(async () => problems.length > 0);
  await Bun.sleep(60); // some more reads
  expect(problems).toHaveLength(1);
});

test("after close(), a new createFlags reads again", async () => {
  const { relay, flags } = setup({ refreshMs: 20 });
  expect(await flags.get("new-page")).toBe(true);
  await flags.close();
  const again = createFlags(list, { url: relay.url, refreshMs: 20 });
  cleanup.push(() => void again.close());
  relay.state.values["new-page"] = false;
  await until(async () => (await again.get("new-page")) === false);
});

test("close() of old flags leaves newer ones with the same setup alone", async () => {
  const { relay, flags } = setup({ refreshMs: 20 });
  const second = createFlags(list, { url: relay.url, refreshMs: 20 });
  await flags.close();
  const third = createFlags(list, { url: relay.url, refreshMs: 20 });
  cleanup.push(() => void third.close());
  expect(await third.get("new-page")).toBe(true);
  await second.close();
  relay.state.values["new-page"] = false;
  await until(async () => (await third.get("new-page")) === false);
});

test("after close(), the old flags keep their last values and ask nobody", async () => {
  const { relay, flags } = setup({ refreshMs: 20 });
  expect(await flags.get("new-page")).toBe(true);
  await flags.close();
  await Bun.sleep(40); // a read that was under way
  const seen = relay.state.requests;
  expect(await flags.get("new-page")).toBe(true);
  expect(await flags.get("mail-sender", { tenant: "tenant-a" })).toBe("smtp"); // a new context: the default
  await Bun.sleep(60);
  expect(relay.state.requests).toBe(seen);
});

test("a caller's own targeting key does not make a context of its own", async () => {
  const { relay, flags } = setup();
  for (let i = 0; i < 20; i++) await flags.get("new-page", { targetingKey: `user-${i}` });
  expect(relay.state.requests).toBe(1);
});

test("a missing flag does not wait again while values are read in the background", async () => {
  const { relay, flags } = setup({ refreshMs: 50 });
  delete relay.state.values["new-page"];
  expect(await flags.get("new-page")).toBe(false);
  relay.state.mode = "slow";
  relay.state.slowMs = 150;
  for (let i = 0; i < 20; i++) {
    expect((await timed(() => flags.get("new-page"))).ms).toBeLessThan(FROM_MEMORY);
    await Bun.sleep(10);
  }
});

test("two API keys for one relay do not share values", async () => {
  const { relay, flags } = setup();
  await flags.get("new-page");
  const seen = relay.state.requests;
  const other = createFlags(list, { url: relay.url, apiKey: "other", refreshMs: 60_000 });
  cleanup.push(() => void other.close());
  await other.get("new-page");
  expect(relay.state.requests).toBe(seen + 1);
});

test("without a URL the app's own OpenFeature provider is left alone", async () => {
  let closed = 0;
  const own = { variants: { on: true }, defaultVariant: "on", disabled: false } as const;
  const provider = Object.assign(new InMemoryProvider({ "new-page": own }), { onClose: async () => void closed++ });
  await OpenFeature.setProviderAndWait(provider);
  const flags = createFlags(list, {});
  expect(await flags.get("new-page")).toBe(false);
  await flags.close();
  expect(closed).toBe(0);
  await OpenFeature.clearProviders();
});

test("a log function that throws does not make a read fail or hang", async () => {
  const flags = createFlags(list, {
    url: "http://127.0.0.1:1",
    refreshMs: 20,
    log: () => {
      throw new Error("no log");
    },
  });
  cleanup.push(() => void flags.close());
  expect(await flags.get("new-page")).toBe(false);
  await Bun.sleep(60);
  expect(await flags.get("mail-sender")).toBe("smtp");
});

test("a redirect is not followed, so the key stays with the relay", async () => {
  const { relay } = setup();
  const moved = Bun.serve({ port: 0, fetch: () => Response.redirect(`${relay.url}/ofrep/v1/evaluate/flags`, 307) });
  const flags = createFlags(list, { url: `http://127.0.0.1:${moved.port}`, apiKey: "k", log: () => {} });
  cleanup.push(() => {
    void flags.close();
    void moved.stop(true);
  });
  expect(await flags.get("new-page")).toBe(false);
  expect(relay.state.requests).toBe(0);
});

describe("ETags", () => {
  test("an answer that did not change is a 304, for each context alone, and a flip still arrives", async () => {
    const { relay, flags } = setup({ refreshMs: 20 });
    expect(await flags.get("mail-sender", { tenant: "tenant-a" })).toBe("api");
    expect(await flags.get("mail-sender", { tenant: "tenant-b" })).toBe("smtp");
    await until(async () => relay.state.unchanged >= 6);
    expect(relay.state.requests - relay.state.unchanged).toBe(2); // the first read of each context
    expect(await flags.get("mail-sender", { tenant: "tenant-a" })).toBe("api");
    expect(await flags.get("mail-sender", { tenant: "tenant-b" })).toBe("smtp");
    relay.state.values["mail-sender"] = { "tenant-a": "smtp", "*": "api" };
    await until(async () => (await flags.get("mail-sender", { tenant: "tenant-a" })) === "smtp");
    await until(async () => (await flags.get("mail-sender", { tenant: "tenant-b" })) === "api");
  });

  test("a relay that comes back with the same values is good again", async () => {
    const { relay, flags, problems } = setup({ refreshMs: 20 });
    expect(await flags.get("new-page")).toBe(true);
    relay.state.mode = "500";
    await until(async () => problems.length === 1);
    relay.state.mode = "ok";
    await until(async () => problems.length === 2);
    expect(problems[1]).toContain("answers again");
    expect(await flags.get("new-page")).toBe(true);
  });

  test("a relay without ETags works as before", async () => {
    const { relay, flags } = setup({ refreshMs: 20 });
    relay.state.etags = false;
    expect(await flags.get("new-page")).toBe(true);
    relay.state.values["new-page"] = false;
    await until(async () => (await flags.get("new-page")) === false);
  });
});

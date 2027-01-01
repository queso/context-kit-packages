import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";

let script = "";
beforeAll(() => {
  const built = Bun.spawnSync(["bunx", "tsc", "-p", "src/__tests__/nakama-tsconfig.json"], {
    cwd: `${import.meta.dir}/../..`,
  });
  if (built.exitCode !== 0) throw new Error(built.stdout.toString());
  script = readFileSync(`${import.meta.dir}/../../dist/test/nakama.js`, "utf8");
});

type Headers = Record<string, string>;
type Answer = ((sent: Headers) => { code: number; body: string; headers?: Record<string, string[]> }) | "throws";
const answer =
  (values: Record<string, unknown>): Answer =>
  () => ({
    code: 200,
    body: JSON.stringify({ flags: Object.entries(values).map(([key, value]) => ({ key, value })) }),
  });

/** One Nakama server: a cache all VMs share, and the poller match. Each vm() is a VM of its pool. */
function server(first: Answer, env: Record<string, string> = { FLAGS_URL: "http://relay", FLAGS_API_KEY: "k" }) {
  const cache = new Map<string, { value: unknown; until: number }>();
  let now = 0;
  const requests: { url: string; headers: Record<string, string>; timeout: number }[] = [];
  const logs: string[] = [];
  const starts: string[] = [];
  const pollers: { id: string; tick: number; ended: boolean; state: unknown }[] = [];
  const state = { answer: first };
  const make = () => vm.runInContext(`${script};({ flags, mapFlags, featureFlagsMatch })`, vm.createContext({})) as any;
  const main = make();
  const logger = {
    info: (m: string) => (m.startsWith("feature flags: the match runs") ? starts : logs).push(m),
    warn: (m: string, ...a: string[]) => logs.push(m.replace("%s", a[0] ?? "")),
  };
  const context = (id: string) => ({ env, matchId: id });
  const nk: any = {
    localcacheGet: (k: string, d?: unknown) => {
      const entry = cache.get(k);
      return entry !== undefined && now < entry.until ? entry.value : d;
    },
    // Without a time to live an entry stays, as in Nakama.
    localcachePut: (k: string, v: unknown, ttlSec = 0) => {
      if (!["string", "number", "boolean"].includes(typeof v)) throw new TypeError("unsupported value type");
      cache.set(k, { value: v, until: ttlSec > 0 ? now + ttlSec : Infinity });
    },
    httpRequest: (url: string, _m: string, headers: Record<string, string>, _b: string, timeout: number) => {
      requests.push({ url, headers, timeout });
      if (state.answer === "throws") throw new Error("context deadline exceeded");
      return state.answer({ ...headers });
    },
    matchCreate: (name: string) => {
      expect(name).toBe("feature_flags");
      const poller = { id: `m${pollers.length}`, tick: 0, ended: false, state: {} as unknown };
      pollers.push(poller);
      poller.state = main.featureFlagsMatch.matchInit(context(poller.id), logger, nk).state;
      return poller.id;
    },
  };
  const run = (seconds: number) => {
    for (let s = 0; s < seconds; s++, now++)
      for (const p of pollers.filter((p) => !p.ended)) {
        const next = main.featureFlagsMatch.matchLoop(context(p.id), logger, nk, {}, p.tick++, p.state);
        if (next === null) p.ended = true;
        else p.state = next.state;
      }
  };
  return { state, cache, requests, logs, starts, pollers, run, nk, vm: make };
}
const good = { "mail-sender": "api", "new-page": true, "map-dunes": false };

test("the first read starts one poller, which reads once within the cold limit", () => {
  const s = server(answer(good));
  const { flags } = s.vm();
  expect(flags.get(s.nk, "mail-sender")).toBe("api");
  expect(flags.get(s.nk, "new-page")).toBe(true);
  expect(s.pollers).toHaveLength(1);
  expect(s.requests).toEqual([
    {
      url: "http://relay/ofrep/v1/evaluate/flags",
      headers: { "Content-Type": "application/json", "X-API-Key": "k" },
      timeout: 200,
    },
  ]);
});

test("every VM of the pool sees the values, and none asks the relay itself", () => {
  const s = server(answer(good));
  s.vm().flags.get(s.nk, "new-page");
  for (let i = 0; i < 5; i++) expect(s.vm().flags.get(s.nk, "new-page")).toBe(true);
  expect(s.requests).toHaveLength(1);
});

const bad: Record<string, Answer> = {
  "down or slow": "throws",
  "not JSON": () => ({ code: 200, body: "<html>" }),
  "wrong shape": () => ({ code: 200, body: '["what"]' }),
  null: () => ({ code: 200, body: "null" }),
  "HTTP 500": () => ({ code: 500, body: "{}" }),
  "HTTP 401": () => ({ code: 401, body: "{}" }),
  "unknown flag": answer({}),
  "wrong type or value": answer({ "mail-sender": 7, "new-page": "yes", "map-dunes": "no" }),
};
describe("a bad answer", () => {
  for (const [name, broken] of Object.entries(bad)) {
    test(`${name}: defaults when cold, last good values after that, and one log line`, () => {
      const cold = server(broken);
      const c = cold.vm();
      expect([
        c.flags.get(cold.nk, "mail-sender"),
        c.flags.get(cold.nk, "new-page"),
        c.mapFlags.get(cold.nk, "map-dunes"),
      ]).toEqual(["smtp", false, true]);

      const s = server(answer(good));
      const v = s.vm();
      v.flags.get(s.nk, "new-page");
      s.state.answer = broken;
      s.run(65);
      expect(s.requests.length).toBe(7);
      expect([
        v.flags.get(s.nk, "mail-sender"),
        v.flags.get(s.nk, "new-page"),
        v.mapFlags.get(s.nk, "map-dunes"),
      ]).toEqual(["api", true, false]);
      expect(s.logs).toHaveLength(1);
      s.state.answer = answer({ ...good, "new-page": false });
      s.run(11);
      expect(v.flags.get(s.nk, "new-page")).toBe(false);
      expect(s.logs).toHaveLength(2);
    });
  }
});

test("a list built after the script loaded: defaults from the list, and a missing optional flag is not a problem", () => {
  const s = server(answer({ "mail-sender": "api", "new-page": true }));
  const { mapFlags } = s.vm();
  expect(mapFlags.get(s.nk, "map-dunes")).toBe(true);
  expect(mapFlags.get(s.nk, "map-unfinished")).toBe(false);
  s.state.answer = answer({ "mail-sender": "api", "new-page": true, "map-unfinished": true, "map-dunes": false });
  s.run(11);
  expect(mapFlags.get(s.nk, "map-dunes")).toBe(false);
  expect(mapFlags.get(s.nk, "map-unfinished")).toBe(true);
  expect(s.logs).toEqual([]);
});

test("two pollers started at the same moment: one ends", () => {
  const s = server(answer(good));
  s.vm().flags.get(s.nk, "new-page");
  s.nk.matchCreate("feature_flags");
  s.run(3);
  expect(s.pollers.filter((p) => !p.ended)).toHaveLength(1);
});

test("a poller that stops is replaced by the next get() after 30 s", () => {
  const s = server(answer(good));
  const { flags } = s.vm();
  flags.get(s.nk, "new-page");
  s.run(40); // longer than the 30 s: a poller that runs keeps its place
  flags.get(s.nk, "new-page");
  expect(s.pollers).toHaveLength(1);
  s.pollers[0]!.ended = true;
  s.state.answer = answer({ ...good, "new-page": false });
  s.run(28);
  expect(flags.get(s.nk, "new-page")).toBe(true);
  expect(s.pollers).toHaveLength(1);
  s.run(3);
  expect(flags.get(s.nk, "new-page")).toBe(false);
  expect(s.pollers).toHaveLength(2);
});

test("the log says once that the match runs", () => {
  const s = server(answer(good));
  s.vm().flags.get(s.nk, "new-page");
  s.run(25);
  expect(s.starts).toEqual(["feature flags: the match runs, values from the relay"]);
});

test("without FLAGS_URL: defaults, no request, and the log says so", () => {
  const s = server(answer(good), {});
  const { flags } = s.vm();
  expect(flags.get(s.nk, "mail-sender")).toBe("smtp");
  s.run(25);
  expect(flags.get(s.nk, "new-page")).toBe(false);
  expect(s.requests).toEqual([]);
  expect(s.starts).toEqual(["feature flags: the match runs, without FLAGS_URL, so defaults"]);
  expect(s.logs).toEqual([]);
});

test("a poller that cannot start: defaults, no throw", () => {
  const s = server(answer(good));
  s.nk.matchCreate = () => {
    throw new Error("not registered");
  };
  expect(s.vm().flags.get(s.nk, "mail-sender")).toBe("smtp");
});

test("the log names a second flag that goes wrong, and not each different text of a failed request", () => {
  const s = server(answer({ ...good, "mail-sender": "apy" }));
  s.vm().flags.get(s.nk, "new-page");
  s.run(21);
  expect(s.logs).toHaveLength(1);
  s.state.answer = answer({ ...good, "mail-sender": "apy", "new-page": "yes" });
  s.run(20);
  expect(s.logs).toHaveLength(2);
  expect(s.logs[1]).toContain('new-page="yes"');
  let request = 0;
  s.state.answer = () => ({ code: 500 + request++, body: "" });
  s.run(40);
  expect(s.logs).toHaveLength(3);
});

/** As the relay answers: an ETag over the body, and a 304 to a request that has it. */
const withETag =
  (values: Record<string, unknown>): Answer =>
  (sent) => {
    const { body } = (answer(values) as Exclude<Answer, string>)({});
    const etag = `"${Bun.hash(body)}"`;
    return sent["If-None-Match"] === etag
      ? { code: 304, body: "", headers: { Etag: [etag] } }
      : { code: 200, body, headers: { Etag: [etag] } };
  };

describe("ETags", () => {
  test("an answer that did not change is a 304, and a flip still arrives", () => {
    const s = server(withETag(good));
    const { flags } = s.vm();
    expect(flags.get(s.nk, "new-page")).toBe(true);
    s.run(35);
    const sent = s.requests.map((r) => r.headers["If-None-Match"]);
    expect(sent).toEqual([undefined, undefined, expect.any(String), sent[2]]);
    expect(flags.get(s.nk, "new-page")).toBe(true);
    s.state.answer = withETag({ ...good, "new-page": false });
    s.run(10);
    expect(flags.get(s.nk, "new-page")).toBe(false);
    expect(s.logs).toEqual([]);
  });

  test("two matches that start together and read different answers: the right values win", () => {
    const s = server(withETag({ ...good, "new-page": false }));
    const start = s.nk.matchCreate;
    s.nk.matchCreate = (name: string) => {
      // The other match reads the new values, and this one then writes the old ones over them.
      s.state.answer = withETag(good);
      start(name);
      s.state.answer = withETag({ ...good, "new-page": false });
      const id = start(name);
      s.state.answer = withETag(good);
      return id;
    };
    const { flags } = s.vm();
    expect(flags.get(s.nk, "new-page")).toBe(false);
    s.run(11);
    expect(s.pollers.filter((p) => !p.ended)).toHaveLength(1);
    expect(flags.get(s.nk, "new-page")).toBe(true);
  });

  test("an ETag header without a value is no ETag", () => {
    const s = server((sent) => ({ ...(answer(good) as Exclude<Answer, string>)(sent), headers: { Etag: [] } }));
    s.vm().flags.get(s.nk, "new-page");
    s.run(21);
    expect(s.requests).toHaveLength(3);
    expect(s.requests[2]!.headers).not.toHaveProperty("If-None-Match");
  });

  test("after a failure it asks for everything again, and the log is right", () => {
    const wrong = { ...good, "mail-sender": "apy" };
    const s = server(withETag(wrong));
    s.vm().flags.get(s.nk, "new-page");
    s.run(21);
    s.state.answer = "throws";
    s.run(10);
    s.state.answer = withETag(wrong);
    s.run(20);
    expect(s.logs).toHaveLength(3); // the wrong value, the failure, the wrong value again
    expect(s.logs[2]).toContain('mail-sender="apy"');
  });

  test("a 304 that nobody asked for is a failure", () => {
    const s = server(() => ({ code: 304, body: "" }));
    expect(s.vm().flags.get(s.nk, "mail-sender")).toBe("smtp");
    expect(s.logs).toHaveLength(1);
  });
});

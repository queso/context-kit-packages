// The Nakama half. scripts/build-nakama.ts puts it with core.ts into one global script, because a
// Nakama module is compiled as one file without imports.
//
// Reading: every VM of the pool and every match can see nk.localcache, so get() is one lookup there.
// Refreshing: nk.httpRequest blocks the VM that calls it, so only one empty match of our own does
// it, once in REFRESH_SEC. It starts with the first get() after a server start, which waits for the
// first values up to COLD_START_MS.
import { type CheckedList, type FlagList, type FlagValue, isAllowed, valuesIn } from "./core.js";

export const MATCH_NAME = "feature_flags";
const PREFIX = "feature_flags.";
const OWNER = PREFIX + "poller";
/** A poller that stops is replaced by the next get() after this long. */
const OWNER_TTL_SEC = 30;
const REFRESH_SEC = 10;
const COLD_START_MS = 200;
const BACKGROUND_MS = 2000;

// Filled while the script loads, which every VM does before its globals are frozen.
const lists: (() => FlagList)[] = [];

export interface NakamaFlags<T extends FlagList> {
  /** Never throws. */
  get<K extends keyof T & string>(nk: nkruntime.Nakama, flag: K): FlagValue<T[K]>;
}

/**
 * Call at the top level of the script. Pass a function when the list is only complete once the
 * whole script has loaded.
 */
export function createFlags<const T extends FlagList>(list: () => T & CheckedList<T>): NakamaFlags<T>;
export function createFlags<const T extends FlagList>(list: T & CheckedList<T>): NakamaFlags<T>;
export function createFlags<T extends FlagList>(list: T | (() => T)): NakamaFlags<T> {
  let built: T | undefined;
  const read = function (): T {
    if (built === undefined) built = typeof list === "function" ? list() : list;
    return built;
  };
  lists.push(read);
  return {
    get: function (nk, flag) {
      if (nk.localcacheGet(OWNER) === undefined) startPoller(nk);
      const value = nk.localcacheGet(PREFIX + "value." + flag);
      const definition = read()[flag]!;
      // Checked here too: another list can have the same flag with other values.
      return (isAllowed(definition, value) ? value : definition.default) as FlagValue<T[typeof flag]>;
    },
  };
}

function startPoller(nk: nkruntime.Nakama): void {
  try {
    nk.localcachePut(OWNER, "starting", OWNER_TTL_SEC);
    nk.matchCreate(MATCH_NAME);
  } catch (error) {
    // Defaults and last good values stay in use. The next try is in OWNER_TTL_SEC. There is no logger
    // here, so a match that starts says so (init), and the README says what it means without that line.
  }
}

/**
 * Reads all values in one OFREP request. Only good values are stored, everything else is left as it was.
 * Takes the ETag of the last good answer and returns that of this one, or "" when the next request
 * should ask for everything.
 */
export function refresh(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  timeoutMs: number,
  etag: string,
): string {
  const url = ctx.env["FLAGS_URL"];
  if (!url) return "";
  let problem = "";
  let unreadable = false;
  let next = "";
  try {
    const headers: { [name: string]: string } = { "Content-Type": "application/json" };
    if (ctx.env["FLAGS_API_KEY"]) headers["X-API-Key"] = ctx.env["FLAGS_API_KEY"]!;
    if (etag !== "") headers["If-None-Match"] = etag;
    const body = JSON.stringify({ context: { targetingKey: "server" } });
    const response = nk.httpRequest(url + "/ofrep/v1/evaluate/flags", "post", headers, body, timeoutMs);
    // Nothing changed since the last good answer, so neither did its problems.
    if (response.code === 304 && etag !== "") return etag;
    const values = response.code === 200 ? valuesIn(JSON.parse(response.body)) : undefined;
    if (values === undefined) throw new Error("HTTP " + response.code + ", not an OFREP bulk answer");
    for (const list of lists) {
      for (const flag of Object.keys(list())) {
        const definition = list()[flag]!;
        // The cache keeps true and false as they are. Only its type says text.
        if (isAllowed(definition, values[flag])) nk.localcachePut(PREFIX + "value." + flag, values[flag] as string);
        else if (values[flag] !== undefined || !definition.optional)
          problem += " " + flag + "=" + JSON.stringify(values[flag]);
      }
    }
    next = etagOf(response);
    if (problem !== "") problem = "not in the flags file, or set to a value the code does not know:" + problem;
  } catch (error) {
    unreadable = true;
    // The next request asks for everything, so that the log can say what is right and wrong by then.
    problem = "the relay cannot be read: " + error;
  }
  // One line for each change of state, not one for each poll. The text of a failed request can
  // differ each time, so all of those count as one state.
  const state = unreadable ? "unreadable" : problem;
  if (state !== nk.localcacheGet(PREFIX + "problem", "")) {
    if (problem === "") logger.info("feature flags: the relay answers again");
    else logger.warn("feature flags: %s. Last good values and defaults stay in use", problem);
  }
  nk.localcachePut(PREFIX + "problem", state);
  return next;
}

function etagOf(response: nkruntime.HttpResponse): string {
  // An object with a list for each name. The type in nakama-runtime says string[].
  const headers = (response.headers || {}) as unknown as { [name: string]: string[] };
  for (const name of Object.keys(headers)) {
    if (name.toLowerCase() === "etag") return headers[name]![0] || "";
  }
  return "";
}

export function init(ctx: nkruntime.Context, logger: nkruntime.Logger, nk: nkruntime.Nakama) {
  const source = ctx.env["FLAGS_URL"] ? "values from the relay" : "without FLAGS_URL, so defaults";
  logger.info("feature flags: the match runs, " + source);
  refresh(ctx, logger, nk, COLD_START_MS, "");
  // Without the ETag of this read. Another match that starts now can write its values over ours, and
  // later answers of 304 would then keep them. The next read writes them all, and by then one match is
  // left.
  return { state: { etag: "" }, tickRate: 1, label: MATCH_NAME };
}

export function loop(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  tick: number,
  state: nkruntime.MatchState,
) {
  // Two first requests at the same moment can start two pollers. One of them ends here.
  const owner = nk.localcacheGet(OWNER, "starting");
  if (owner !== "starting" && owner !== ctx.matchId) return null;
  nk.localcachePut(OWNER, ctx.matchId!, OWNER_TTL_SEC);
  if (tick > 0 && tick % REFRESH_SEC === 0) {
    state.etag = refresh(ctx, logger, nk, BACKGROUND_MS, state.etag);
  }
  return { state: state };
}

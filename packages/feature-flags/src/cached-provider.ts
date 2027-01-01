import type { EvaluationContext, FlagValue, JsonValue, Provider, ResolutionDetails } from "@openfeature/server-sdk";
import { type FlagList, isAllowed } from "./core.js";

export interface CachedProviderOptions {
  /** The longest a request waits for a first value. */
  coldStartMs: number;
  /** How often every value in use is read again in the background. */
  refreshMs: number;
  log: (message: string) => void;
}

export interface Answer {
  /** The raw value of every flag. */
  values: Readonly<Record<string, unknown>>;
  etag: string | undefined;
}

/**
 * Reads every flag for one context, or says that nothing changed since the answer with this ETag.
 * Rejects if the answer is not usable, and always settles.
 */
export type ReadValues = (context: EvaluationContext, etag: string | undefined) => Promise<Answer | "unchanged">;

interface Snapshot {
  context: EvaluationContext;
  /** Last good values. A flag without one gets the default from the code. */
  values: Map<string, FlagValue>;
  /** Of the last usable answer for this context. */
  etag: string | undefined;
  refreshing: Promise<void> | undefined;
  /** The first read has ended, well or not. After that nobody waits for this context. */
  loaded: boolean;
}

/** Contexts are tenants, regions and the like. This only stops a mistake, such as one context per request. */
const MAX_CONTEXTS = 1000;

/**
 * An OpenFeature server provider that answers from memory.
 *
 * A value changes only when the relay gives a good one. Any failure, a flag it does not know, and a
 * value the flag list does not allow leave the last good value in place, or the default from the
 * code if there never was one. Only the first read of a context can wait.
 */
export class CachedProvider implements Provider {
  readonly runsOn = "server";
  readonly metadata = { name: "Cached flags" };
  private readonly snapshots = new Map<string, Snapshot>();
  private readonly reported = new Set<string>();
  private readonly timer: ReturnType<typeof setInterval>;
  private down = false;
  /** A closed provider starts no more reads, so createFlags puts a new one in its place. */
  closed = false;

  constructor(
    private readonly readValues: ReadValues,
    private readonly list: FlagList,
    private readonly options: CachedProviderOptions,
  ) {
    this.timer = setInterval(() => {
      for (const snapshot of this.snapshots.values()) void this.refresh(snapshot);
    }, options.refreshMs);
    this.timer.unref();
  }

  resolveBooleanEvaluation(flag: string, fallback: boolean, context: EvaluationContext) {
    return this.resolve(flag, fallback, context);
  }
  resolveStringEvaluation(flag: string, fallback: string, context: EvaluationContext) {
    return this.resolve(flag, fallback, context);
  }
  resolveNumberEvaluation(_flag: string, fallback: number) {
    return Promise.resolve({ value: fallback, reason: "DEFAULT" });
  }
  resolveObjectEvaluation<T extends JsonValue>(_flag: string, fallback: T) {
    return Promise.resolve({ value: fallback, reason: "DEFAULT" });
  }

  async onClose() {
    clearInterval(this.timer);
    this.closed = true;
  }

  private async resolve<T extends boolean | string>(
    flag: string,
    fallback: T,
    context: EvaluationContext,
  ): Promise<ResolutionDetails<T>> {
    const key = JSON.stringify(Object.entries(context).sort(([a], [b]) => (a < b ? -1 : 1)));
    let snapshot = this.snapshots.get(key);
    if (snapshot === undefined) {
      snapshot = { context, values: new Map(), etag: undefined, refreshing: undefined, loaded: false };
      if (this.snapshots.size < MAX_CONTEXTS) this.snapshots.set(key, snapshot);
      else this.report("contexts", `more than ${MAX_CONTEXTS} different contexts, new ones are not cached`);
      const first = this.refresh(snapshot);
      // Once the relay is known to be down nobody waits for it again until it has answered.
      if (!this.down && !(await within(first, this.options.coldStartMs))) this.markDown();
    } else if (snapshot.refreshing !== undefined && !snapshot.loaded && !this.down) {
      // Another request is already waiting for this context's first values.
      await within(snapshot.refreshing, this.options.coldStartMs);
    }
    const value = snapshot.values.get(flag);
    return value === undefined ? { value: fallback, reason: "DEFAULT" } : { value: value as T, reason: "CACHED" };
  }

  /** Reads every flag of the list for one context. Never rejects. One at a time for each context. */
  private refresh(snapshot: Snapshot): Promise<void> {
    if (this.closed) return Promise.resolve();
    snapshot.refreshing ??= this.readValues(snapshot.context, snapshot.etag)
      .catch(() => undefined)
      .then((answer) => {
        snapshot.refreshing = undefined;
        snapshot.loaded = true;
        if (answer === undefined) return this.markDown();
        if (this.down) this.log("flags: the relay answers again");
        this.down = false;
        if (answer === "unchanged") return;
        snapshot.etag = answer.etag;
        for (const [flag, definition] of Object.entries(this.list)) {
          const value = answer.values[flag];
          if (isAllowed(definition, value)) {
            snapshot.values.set(flag, value as FlagValue);
            this.reported.delete(flag);
          } else if (value !== undefined || !definition.optional) {
            const problem =
              value === undefined
                ? "is not in the flags file"
                : `is set to ${JSON.stringify(value)}, which the code does not know`;
            this.report(flag, `"${flag}" ${problem}. Its last good value or its default stays in use`);
          }
        }
      });
    return snapshot.refreshing;
  }

  /** The app's own function. If it throws, no read may fail or hang because of it. */
  private log(message: string) {
    try {
      this.options.log(message);
    } catch {
      // Nowhere left to report it.
    }
  }

  private markDown() {
    if (!this.down) this.log("flags: the relay cannot be read, last good values and defaults stay in use");
    this.down = true;
  }

  private report(key: string, message: string) {
    if (this.reported.has(key)) return;
    this.reported.add(key);
    this.log(`flags: ${message}`);
  }
}

/** False if the work took longer than `ms`. */
function within(work: Promise<void>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    void work.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

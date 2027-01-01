// The flag list and its rules. Shared by the Node/Bun entry and the Nakama script, so no imports.

/**
 * An on/off flag, or a choice from a list of texts. The default is today's behaviour. An optional
 * flag may be missing from the flags file, which then says nothing about it. A browser flag is one
 * that anybody may see.
 */
export type FlagDefinition =
  | (Options & { readonly default: boolean; readonly values?: undefined })
  | (Options & { readonly values: readonly string[]; readonly default: string });

export interface Options {
  readonly optional?: boolean;
  readonly browser?: boolean;
}

export type FlagList = Readonly<Record<string, FlagDefinition>>;

/** Makes the compiler refuse a default that is not one of the flag's own values. */
export type CheckedList<T> = {
  readonly [K in keyof T]: T[K] extends { readonly values: readonly (infer V)[] }
    ? Options & { readonly values: readonly V[]; readonly default: V }
    : Options & { readonly default: boolean };
};

export type FlagValue<D> = D extends { readonly values: readonly (infer V)[] } ? V : boolean;

/** Whether a value from the relay is one the code knows how to handle. */
export function isAllowed(definition: FlagDefinition | undefined, value: unknown): boolean {
  if (definition === undefined) return false;
  if (definition.values === undefined) return typeof value === "boolean";
  return typeof value === "string" && definition.values.indexOf(value) !== -1;
}

/** The values in an OFREP bulk answer, or undefined if it is not one. */
export function valuesIn(body: unknown): Record<string, unknown> | undefined {
  const flags = (body as { flags?: unknown } | null | undefined)?.flags;
  if (!Array.isArray(flags)) return undefined;
  const values = Object.create(null) as Record<string, unknown>; // the names come from outside
  for (const flag of flags as ({ key?: unknown; value?: unknown } | null)[]) {
    if (flag && typeof flag.key === "string") values[flag.key] = flag.value;
  }
  return values;
}

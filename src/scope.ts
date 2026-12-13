/**
 * Decoded data of one call, and ERC-7730 path resolution over it.
 *
 * Every decoded value lives in one flat store keyed by its full dot-path. A
 * scope says which prefix relative and `~.` paths are resolved against.
 */

import type { ArgumentValue, BaseResolvePath } from "./descriptor.js";
import { invalidDescriptor } from "./errors.js";

export interface DecodedStore {
  values: Map<string, ArgumentValue>;
  arrayLengths: Map<string, number>;
}

export interface Scope {
  /** Prefix for paths without a root: the enclosing object or switch case. */
  local?: string;
  /** Prefix for `~.` paths. */
  tilde?: string;
  /** The current step of a bundle: `~.name` reads its named fields. */
  bundle?: { key: string; names: Set<string> };
  /** `$index` of the innermost iteration. */
  index?: number;
}

export function createStore(): DecodedStore {
  return { values: new Map(), arrayLengths: new Map() };
}

export function joinKey(prefix: string | undefined, rest: string): string {
  return prefix === undefined ? rest : `${prefix}.${rest}`;
}

/** Full store key of a path, or undefined if an index is out of range. */
export function storeKey(
  path: string,
  scope: Scope,
  store: DecodedStore,
): string | undefined {
  let p = path;
  if (p.includes("$index")) {
    if (scope.index === undefined) {
      invalidDescriptor(`'$index' used outside an iteration in '${path}'`);
    }
    p = p.split("[$index]").join(`[${scope.index}]`);
  }
  if (p.startsWith("#.")) p = p.slice(2);
  // A case whose tuple is an array has `~` itself as the array: `~.[]`.
  else if (p === "~") p = scope.tilde ?? p;
  else if (p.startsWith("~.")) {
    const rest = p.slice(2);
    const named = scope.bundle?.names.has(rest.split(".")[0]);
    p = joinKey(named ? scope.bundle?.key : scope.tilde, rest);
  } else if (!p.startsWith("@.")) p = joinKey(scope.local, p);
  return resolveIndices(p, store);
}

/**
 * Number of elements under `key`. A `bytes` value is indexed by its bytes,
 * which are added to the store the first time they are asked for.
 */
export function arrayLength(store: DecodedStore, key: string): number {
  const known = store.arrayLengths.get(key);
  if (known !== undefined) return known;
  const value = store.values.get(key);
  if (value?.type !== "bytes" || value.fixed) return 0;
  value.bytes.forEach((byte, i) => {
    store.values.set(`${key}.[${i}]`, { type: "uint", value: BigInt(byte) });
  });
  store.arrayLengths.set(key, value.bytes.length);
  return value.bytes.length;
}

/**
 * Resolve paths in `scope`. `base` answers the `@.` and `$.` roots; decoded
 * entries of `@.data` are found in the store.
 */
export function scopedResolvePath(
  store: DecodedStore,
  scope: Scope,
  base: BaseResolvePath,
): BaseResolvePath {
  return (path) => {
    if (path.startsWith("$.")) return base(path);
    const key = storeKey(path, scope, store);
    if (key === undefined) return undefined;
    return (
      store.values.get(key) ?? (key.startsWith("@.") ? base(key) : undefined)
    );
  };
}

/**
 * Prepare the indices in a dot-path. Per ERC-7730, `.[-N]` is the Nth element
 * from the end. Returns `undefined` if a negative index has no matching array
 * or is out of bounds.
 */
function resolveIndices(path: string, store: DecodedStore): string | undefined {
  if (!path.includes("[")) return path;
  const segments = path.split(".");
  for (let i = 0; i < segments.length; i++) {
    const match = segments[i].match(/^\[(-?\d+)\]$/);
    if (!match) continue;
    const length = arrayLength(store, segments.slice(0, i).join("."));
    let index = parseInt(match[1], 10);
    if (index >= 0) continue;
    index += length;
    if (index < 0) return undefined;
    segments[i] = `[${index}]`;
  }
  return segments.join(".");
}

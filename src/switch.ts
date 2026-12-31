/** Matching a value against the keys of `cases`, a map or an enum. */

import type { ArgumentValue, BytesSliceValue } from "./descriptor.js";
import { invalidDescriptor } from "./errors.js";
import { bytesToHex } from "./utils.js";

type Value = ArgumentValue | BytesSliceValue;

/** What a value is compared by: integers as decimal, byte strings as hex. */
function valueId(value: Value): string {
  switch (value.type) {
    case "uint":
    case "int":
      return String(value.value);
    case "bool":
      return value.value ? "1" : "0";
    case "address":
    case "bytes":
    case "bytes-slice":
      return bytesToHex(value.bytes).toLowerCase();
    case "string":
      return value.value;
  }
}

/** The entry whose key has the id of `value`. Two such keys are an error. */
function find<T>(
  entries: Record<string, T>,
  value: Value,
  keyId: (key: string) => string | undefined,
): T | undefined {
  const ids = new Map<string, T>();
  for (const [key, entry] of Object.entries(entries)) {
    const id = keyId(key);
    if (id === undefined) continue;
    if (ids.has(id)) invalidDescriptor(`Two keys match the value ${id}`);
    ids.set(id, entry);
  }
  return ids.get(valueId(value));
}

/** The case for `value`, else `$default`, else undefined. */
export function selectCase<T>(
  cases: Record<string, T>,
  value: Value,
): T | undefined {
  const { $default, ...rest } = cases;
  const found = find(rest, value, (key) => {
    if (value.type === "string") return key;
    // Only a string is written as itself; a key for any other value is hex.
    if (!/^0x([0-9a-fA-F]{2})+$/.test(key)) {
      invalidDescriptor(`Case key '${key}' is not hex`);
    }
    if (value.type === "bytes" || value.type === "bytes-slice") {
      return key.toLowerCase();
    }
    if (value.type === "address") {
      return "0x" + BigInt(key).toString(16).padStart(40, "0");
    }
    return String(BigInt(key));
  });
  return found ?? $default;
}

/** The entry of a map or an enum for `value`. */
export function selectEntry<T>(
  entries: Record<string, T>,
  value: Value,
): T | undefined {
  return find(entries, value, (key) => {
    const lower = key.toLowerCase();
    switch (value.type) {
      case "string":
        return key;
      case "address":
        return /^0x[0-9a-f]{40}$/.test(lower) ? lower : undefined;
      case "bytes":
      case "bytes-slice":
        // A decimal key is a number, a hex key is the exact bytes.
        if (/^\d+$/.test(lower)) {
          return value.bytes.length > 0 &&
            BigInt(lower) === BigInt(bytesToHex(value.bytes))
            ? valueId(value)
            : undefined;
        }
        return /^0x([0-9a-f]{2})*$/.test(lower) ? lower : undefined;
      case "bool":
        if (lower === "true") return "1";
        if (lower === "false") return "0";
    }
    return /^(-?\d+|0x[0-9a-f]+)$/.test(lower)
      ? String(BigInt(lower))
      : undefined;
  });
}

/** Apply the `mask` of a `switch` expression, a map or an enum. */
export function applyMask(value: Value, mask: string): ArgumentValue {
  if (value.type !== "uint") {
    invalidDescriptor("mask needs an unsigned integer");
  }
  if (!/^(0x[0-9a-fA-F]+|0b[01]+)$/.test(mask)) {
    invalidDescriptor(`Bad mask '${mask}'`);
  }
  return { type: "uint", value: value.value & BigInt(mask) };
}

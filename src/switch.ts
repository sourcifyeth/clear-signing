/** Matching a `switch` (or `operation`) value against its `cases`. */

import type { ArgumentValue, BytesSliceValue } from "./descriptor.js";
import { invalidDescriptor } from "./errors.js";
import { bytesToHex } from "./utils.js";

/**
 * Integers, addresses and booleans match a key with the same integer value;
 * byte strings only a key with exactly the same bytes.
 */
export function keyMatches(
  key: string,
  value: ArgumentValue | BytesSliceValue,
): boolean {
  switch (value.type) {
    case "uint":
    case "int":
      return integer(key) === value.value;
    case "bool":
      return integer(key) === (value.value ? 1n : 0n);
    case "address":
      return integer(key) === BigInt(bytesToHex(value.bytes));
    case "bytes":
    case "bytes-slice":
      return key.toLowerCase() === bytesToHex(value.bytes).toLowerCase();
    case "string":
      return key === value.value;
  }
}

function integer(key: string): bigint | undefined {
  return /^(0x[0-9a-fA-F]+|0b[01]+|\d+)$/.test(key) ? BigInt(key) : undefined;
}

/** The case for `value`, else `$default`, else undefined. */
export function selectCase<T>(
  cases: Record<string, T>,
  value: ArgumentValue | BytesSliceValue,
): T | undefined {
  const keys = Object.keys(cases).filter((key) => key !== "$default");
  // Only a string is written as itself; a key for any other value is hex.
  const notHex = keys.find((key) => !/^0x([0-9a-fA-F]{2})+$/.test(key));
  if (value.type !== "string" && notHex !== undefined) {
    invalidDescriptor(`Case key '${notHex}' is not hex`);
  }
  const key = keys.find((key) => keyMatches(key, value));
  return key === undefined ? cases.$default : cases[key];
}

/** Apply the `mask` of a `switch` expression or an `enum`. */
export function applyMask(
  value: ArgumentValue | BytesSliceValue,
  mask: string,
): ArgumentValue {
  if (value.type !== "uint") {
    invalidDescriptor("mask needs an unsigned integer");
  }
  const bits = integer(mask);
  if (bits === undefined) invalidDescriptor(`Bad mask '${mask}'`);
  return { type: "uint", value: value.value & bits };
}

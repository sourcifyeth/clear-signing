/**
 * `customEncoding` layout nodes (ERC-7730): validation and decoding.
 */

import type { ArgumentValue } from "./descriptor.js";
import type { DescriptorLayoutEntry, DescriptorLayoutNode } from "./types.js";
import { invalidDescriptor, invalidForInput } from "./errors.js";
import type { DecodedStore } from "./scope.js";
import { joinKey } from "./scope.js";
import { bytesToSignedBigInt, bytesToUnsignedBigInt } from "./utils.js";

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_DEPTH = 32;
const UINT_FORMATS = [
  "amount",
  "tokenAmount",
  "date",
  "duration",
  "unit",
  "enum",
  "chainId",
  "nftName",
];

/** A decoded layout: where each value went in the store. */
export type LayoutTree =
  | { kind: "value"; key: string }
  | { kind: "sequence"; key: string; items: LayoutTree[] }
  | {
      kind: "object";
      key: string;
      entries: { entry: DescriptorLayoutEntry; tree: LayoutTree }[];
    };

export interface LayoutHooks {
  /** Resolve a `lengthPath` written in the object at `objectKey`. */
  length: (
    path: string,
    objectKey: string | undefined,
  ) => ArgumentValue | undefined;
  /** The output value of an entry, which is what other paths read. */
  output: (
    entry: DescriptorLayoutEntry,
    value: ArgumentValue,
    objectKey: string,
  ) => ArgumentValue;
}

/** The layout of an entry: its `schema`, or the one implied by `format`. */
export function entrySchema(
  entry: DescriptorLayoutEntry,
): DescriptorLayoutNode {
  if (entry.schema) return entry.schema;
  if (entry.format === "addressName") {
    return { type: "packed_address", length: 32 };
  }
  if (entry.format && UINT_FORMATS.includes(entry.format)) {
    return { type: "packed_uint", length: 32 };
  }
  return invalidDescriptor(`Entry '${entry.name}' needs a schema`);
}

export function isComplexNode(node: DescriptorLayoutNode): boolean {
  return node.type === "object" || node.type === "sequence";
}

function runsToEnd(node: DescriptorLayoutNode): boolean {
  if (node.type === "sequence") return true;
  if (node.type === "packed_bytes") return node.toEnd === true;
  if (node.type !== "object") return false;
  const last = node.entries.at(-1);
  return last !== undefined && runsToEnd(entrySchema(last));
}

function inRange(value: unknown, min: number, max: number): boolean {
  return (
    Number.isInteger(value) && Number(value) >= min && Number(value) <= max
  );
}

export function validateLayout(node: DescriptorLayoutNode, depth = 0): void {
  if (depth > MAX_DEPTH) invalidDescriptor("Layout is nested too deeply");
  switch (node?.type) {
    case "packed_uint":
    case "packed_int":
    case "packed_bool":
      if (!inRange(node.length, 1, 32)) {
        invalidDescriptor(`${node.type} needs a length from 1 to 32`);
      }
      return;
    case "packed_address":
      if (node.length !== 20 && node.length !== 32) {
        invalidDescriptor("packed_address needs a length of 20 or 32");
      }
      return;
    case "packed_bytes": {
      const set = [node.length, node.lengthPath, node.toEnd].filter(
        (v) => v !== undefined,
      );
      if (
        set.length !== 1 ||
        (node.length !== undefined &&
          !inRange(node.length, 0, Number.MAX_SAFE_INTEGER)) ||
        (node.toEnd !== undefined && node.toEnd !== true)
      ) {
        invalidDescriptor(
          "packed_bytes needs exactly one of length, lengthPath or toEnd",
        );
      }
      return;
    }
    case "object": {
      if (!Array.isArray(node.entries)) {
        invalidDescriptor("object needs entries");
      }
      const names = new Set<string>();
      node.entries.forEach((entry, i) => {
        if (!NAME.test(entry.name ?? "") || names.has(entry.name)) {
          invalidDescriptor(`Bad or repeated entry name '${entry.name}'`);
        }
        names.add(entry.name);
        const schema = entrySchema(entry);
        validateLayout(schema, depth + 1);
        if (entry.format === "customEncoding") {
          invalidDescriptor(`Entry '${entry.name}' cannot use customEncoding`);
        }
        if (isComplexNode(schema) && (entry.format || entry.params)) {
          invalidDescriptor(
            `Entry '${entry.name}' is a structure and cannot have format`,
          );
        }
        if (entry.offset !== undefined && !inRange(entry.offset, 0, 1e9)) {
          invalidDescriptor(`Bad offset on entry '${entry.name}'`);
        }
        if (runsToEnd(schema) && i !== node.entries.length - 1) {
          invalidDescriptor(`Entry '${entry.name}' runs to the end`);
        }
      });
      return;
    }
    case "sequence":
      validateLayout(node.element, depth + 1);
      if (runsToEnd(node.element)) {
        invalidDescriptor("A sequence element cannot run to the end");
      }
      return;
    default:
      invalidDescriptor(
        `Unknown layout node type '${String((node as { type?: unknown })?.type)}'`,
      );
  }
}

function take(buffer: Uint8Array, start: number, length: number): Uint8Array {
  if (start + length > buffer.length) {
    invalidForInput("Layout reads past the end of its buffer");
  }
  return buffer.slice(start, start + length);
}

/** Read one primitive node at `start`. */
export function readPrimitive(
  node: DescriptorLayoutNode,
  buffer: Uint8Array,
  start: number,
  length: () => number,
): { value: ArgumentValue; end: number } {
  const size =
    node.type === "packed_bytes"
      ? length()
      : "length" in node
        ? Number(node.length)
        : 0;
  const bytes = take(buffer, start, size);
  const end = start + size;
  switch (node.type) {
    case "packed_uint":
      return {
        value: { type: "uint", value: bytesToUnsignedBigInt(bytes) },
        end,
      };
    case "packed_int":
      return {
        value: { type: "int", value: bytesToSignedBigInt(bytes) },
        end,
      };
    case "packed_address":
      if (bytes.slice(0, size - 20).some((b) => b !== 0)) {
        invalidForInput("An address word has non-zero high bytes");
      }
      return { value: { type: "address", bytes: bytes.slice(-20) }, end };
    case "packed_bool": {
      const value = bytesToUnsignedBigInt(bytes);
      if (value > 1n) invalidForInput(`A boolean has the value ${value}`);
      return { value: { type: "bool", value: value === 1n }, end };
    }
    default:
      return { value: { type: "bytes", bytes }, end };
  }
}

/**
 * Decode `buffer` into the store under `key`. The whole buffer must be used:
 * bytes left over would be signed without ever being shown.
 */
export function decodeLayout(
  node: DescriptorLayoutNode,
  buffer: Uint8Array,
  key: string,
  store: DecodedStore,
  hooks: LayoutHooks,
): LayoutTree {
  validateLayout(node);

  const decode = (
    node: DescriptorLayoutNode,
    start: number,
    key: string,
    objectKey: string | undefined,
  ): { tree: LayoutTree; end: number } => {
    if (node.type === "object") {
      let position = start;
      const entries = node.entries.map((entry) => {
        position += entry.offset ?? 0;
        take(buffer, 0, position);
        const entryKey = joinKey(key, entry.name);
        const result = decode(entrySchema(entry), position, entryKey, key);
        position = result.end;
        const value = store.values.get(entryKey);
        if (result.tree.kind === "value" && value) {
          store.values.set(entryKey, hooks.output(entry, value, key));
        }
        return { entry, tree: result.tree };
      });
      return { tree: { kind: "object", key, entries }, end: position };
    }

    if (node.type === "sequence") {
      const items: LayoutTree[] = [];
      let position = start;
      while (position < buffer.length) {
        const itemKey = `${key}.[${items.length}]`;
        const result = decode(node.element, position, itemKey, objectKey);
        if (result.end === position) {
          invalidForInput("A sequence element consumes no bytes");
        }
        position = result.end;
        items.push(result.tree);
      }
      store.arrayLengths.set(key, items.length);
      return { tree: { kind: "sequence", key, items }, end: position };
    }

    const { value, end } = readPrimitive(node, buffer, start, () => {
      if (node.type !== "packed_bytes") return 0;
      if (node.toEnd) return buffer.length - start;
      if (node.length !== undefined) return node.length;
      if (node.lengthPath === undefined) {
        invalidDescriptor("packed_bytes needs length, lengthPath or toEnd");
      }
      const length = hooks.length(node.lengthPath, objectKey);
      if (length?.type !== "uint") {
        invalidDescriptor(
          `lengthPath '${node.lengthPath}' is not an unsigned integer`,
        );
      }
      if (length.value > BigInt(buffer.length)) {
        invalidForInput("Layout reads past the end of its buffer");
      }
      return Number(length.value);
    });
    store.values.set(key, value);
    return { tree: { kind: "value", key }, end };
  };

  const { tree, end } = decode(node, 0, key, undefined);
  if (end !== buffer.length) {
    invalidForInput(
      `Layout decodes ${end} bytes of a ${buffer.length}-byte value`,
    );
  }
  return tree;
}

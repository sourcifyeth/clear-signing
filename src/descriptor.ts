/**
 * Shared descriptor utilities for clear signing.
 *
 * Contains descriptor binding checks, path resolution, field/definition merging,
 * metadata resolution, and template interpolation used by both calldata and EIP-712 paths.
 */

import type {
  Descriptor,
  DescriptorFieldFormat,
  DescriptorFieldFormatParams,
  DescriptorFieldFormatType,
  DescriptorFieldGroup,
  DescriptorMetadata,
  FieldType,
  Transaction,
  TypedData,
} from "./types.js";
import {
  bigIntToBytes,
  boolToBytes,
  bytesEqual,
  hexToBytes,
  isAddressString,
  normalizeAddress,
  parseChainId,
  utf8ToBytes,
} from "./utils.js";

/**
 * Check if a calldata descriptor is bound to a specific chain and address.
 */
export function isCalldataDescriptorBoundTo(
  descriptor: Descriptor,
  chainId: number,
  address: string,
): boolean {
  const normalized = normalizeAddress(address);
  return (
    descriptor.context?.contract?.deployments?.some(
      (d) =>
        d.chainId === chainId &&
        typeof d.address === "string" &&
        normalizeAddress(d.address) === normalized,
    ) ?? false
  );
}

/**
 * Check if an EIP-712 descriptor is bound to the given typed data.
 *
 * Verifies both `context.eip712.deployments` (chain + address) and
 * `context.eip712.domain` (key-value constraints) against the message domain.
 */
export function isEip712DescriptorBoundTo(
  descriptor: Descriptor,
  typedData: TypedData,
): boolean {
  const chainId = parseChainId(typedData.domain.chainId);
  const { verifyingContract } = typedData.domain;
  const eip712 = descriptor.context?.eip712;

  // Check deployments
  if (
    chainId !== undefined &&
    verifyingContract !== undefined &&
    eip712?.deployments
  ) {
    const normalized = normalizeAddress(verifyingContract);
    const match = eip712.deployments.some(
      (d) =>
        d.chainId === chainId &&
        typeof d.address === "string" &&
        normalizeAddress(d.address) === normalized,
    );
    if (!match) return false;
  }

  // Check domain constraints
  const domainConstraint = eip712?.domain;
  if (domainConstraint) {
    const messageDomain = typedData.domain as Record<string, unknown>;
    for (const [key, expected] of Object.entries(domainConstraint)) {
      const actual = messageDomain[key];
      if (key === "chainId") {
        if (
          parseChainId(actual as number | string | undefined) !==
          parseChainId(expected as number | string | undefined)
        ) {
          return false;
        }
      } else if (String(actual) !== String(expected)) {
        return false;
      }
    }
  }

  return true;
}

/** Argument value union type. */
export type ArgumentValue = (
  | { type: "address"; bytes: Uint8Array }
  | { type: "uint"; value: bigint }
  | { type: "int"; value: bigint }
  | { type: "bool"; value: boolean }
  | { type: "string"; value: string }
  // `fixed` marks a `bytesN` word, which cannot be indexed like `bytes`.
  | { type: "bytes"; bytes: Uint8Array; fixed?: boolean }
) & {
  /** The output of an `enum`, which a `switch` must not read. */
  enumLabel?: boolean;
};

export type BytesSliceValue = { type: "bytes-slice"; bytes: Uint8Array };

/**
 * Convert a raw JS value (a literal from a parsed descriptor, an EIP-712
 * message value, or an `ifNotIn`/`mustMatch` candidate) into an ArgumentValue
 * by inferring its type from the value's shape.
 *
 * Inference rules:
 *   - `number`                       → uint (bigint)
 *   - `boolean`                      → bool
 *   - 42-char hex string             → address
 *   - other "0x…" hex string         → bytes
 *   - `-`-prefixed decimal string    → int
 *   - unsigned decimal string        → uint
 *   - any other string               → string
 *   - anything else                  → undefined
 *
 * Hex-prefixed strings never coerce to numbers — that would hide bytes values
 * behind a valid BigInt parse. Numeric strings must be plain decimal digits.
 */
export function toArgumentValue(value: unknown): ArgumentValue | undefined {
  if (typeof value === "number") {
    return value < 0
      ? { type: "int", value: BigInt(value) }
      : { type: "uint", value: BigInt(value) };
  }
  if (typeof value === "boolean") {
    return { type: "bool", value };
  }
  if (typeof value === "string") {
    if (isAddressString(value)) {
      return { type: "address", bytes: hexToBytes(value) };
    }
    if (value.startsWith("0x")) {
      try {
        return { type: "bytes", bytes: hexToBytes(value) };
      } catch {
        // Odd-length or malformed hex — reject rather than falling back to
        // string: a "0x…" prefix signals an intended hex literal.
        return undefined;
      }
    }
    if (/^-\d+$/.test(value)) {
      return { type: "int", value: BigInt(value) };
    }
    if (/^\d+$/.test(value)) {
      return { type: "uint", value: BigInt(value) };
    }
    return { type: "string", value };
  }
  return undefined;
}

/**
 * Structural equality for two ArgumentValues.
 *
 * `uint` and `int` are compared by their bigint payload, so a candidate
 * inferred as `uint` (via toArgumentValue) can still match an `int` field.
 * All other type combinations require matching `type`.
 */
export function argumentValueEquals(
  a: ArgumentValue,
  b: ArgumentValue,
): boolean {
  if (
    (a.type === "uint" || a.type === "int") &&
    (b.type === "uint" || b.type === "int")
  ) {
    return a.value === b.value;
  }
  if (a.type !== b.type) return false;
  switch (a.type) {
    case "address":
      return bytesEqual(a.bytes, (b as { bytes: Uint8Array }).bytes);
    case "bytes":
      return bytesEqual(a.bytes, (b as { bytes: Uint8Array }).bytes);
    case "bool":
      return a.value === (b as { value: boolean }).value;
    case "string":
      return a.value === (b as { value: string }).value;
  }
  return false;
}

export function bytesToAddressArgumentValue(
  bytes: Uint8Array,
): { type: "address"; bytes: Uint8Array } | undefined {
  if (bytes.length === 20) {
    return { type: "address", bytes };
  }
  if (bytes.length > 20) {
    return { type: "address", bytes: bytes.slice(bytes.length - 20) };
  }
  return undefined;
}

/**
 * Coerce a resolved path value to an address ArgumentValue.
 *
 * Accepts `address` directly, takes the low 20 bytes of a `bytes`/`bytes-slice`
 * value, and accepts `uint`/`int` whose 32-byte big-endian encoding carries an
 * address in the low 20 bytes. The latter supports descriptors that declare
 * addresses as `uint256` in the ABI (1inch's `Address` user-defined type).
 */
export function resolvedToAddress(
  value: ArgumentValue | BytesSliceValue | undefined,
): { type: "address"; bytes: Uint8Array } | undefined {
  if (!value) return undefined;
  if (value.type === "address") return value;
  if (value.type === "bytes" || value.type === "bytes-slice") {
    return bytesToAddressArgumentValue(value.bytes);
  }
  if (value.type === "uint" || value.type === "int") {
    return bytesToAddressArgumentValue(bigIntToBytes(value.value));
  }
  return undefined;
}

/**
 * Convert an ArgumentValue to its raw byte representation for byte slicing.
 * - uint/int → 32-byte big-endian (two's complement for negative int)
 * - address → 20 bytes
 * - bytes → raw bytes
 * - string → UTF-8 bytes
 * - bool → 1 byte
 */
export function argumentValueToBytes(value: ArgumentValue): Uint8Array {
  switch (value.type) {
    case "address":
      return value.bytes;
    case "uint":
    case "int":
      return bigIntToBytes(value.value);
    case "bytes":
      return value.bytes;
    case "string":
      return utf8ToBytes(value.value);
    case "bool":
      return boolToBytes(value.value);
  }
}

/**
 * Map a field format to the expected FieldType of its primary value.
 *
 * Based on the ERC-7730 spec field format reference:
 * - raw → bytes (fallback, any type is accepted by raw)
 * - amount, tokenAmount, date, duration, unit, enum, nftName, chainId → uint
 * - addressName, tokenTicker → address
 * - calldata → bytes
 * - interoperableAddressName → address
 */
export function fieldTypeForFormat(
  format: DescriptorFieldFormatType,
): FieldType {
  switch (format) {
    case "amount":
    case "tokenAmount":
    case "date":
    case "duration":
    case "unit":
    case "enum":
    case "nftName":
    case "chainId":
      return "uint";
    case "addressName":
    case "tokenTicker":
    case "interoperableAddressName":
      return "address";
    case "calldata":
    case "customEncoding":
    case "raw":
    default:
      return "bytes";
  }
}

export function stripStructuredRootPrefix(path: string): string {
  return path.startsWith("#.") ? path.slice(2) : path;
}

/**
 * Resolves an ERC-7730 path to an ArgumentValue.
 * Handles `@.` (container), `$.` (metadata), `#.` (structured data), and bare paths.
 */
export type ResolvePath = (
  path: string,
) => ArgumentValue | BytesSliceValue | undefined;

export type BaseResolvePath = (path: string) => ArgumentValue | undefined;

export function isFieldGroup(
  field: DescriptorFieldFormat | DescriptorFieldGroup,
): field is DescriptorFieldGroup {
  return "fields" in field;
}

/**
 * Merge a field with its referenced definition (if any).
 * Always returns a DescriptorFieldFormat — the input itself if no $ref is present.
 */
export function mergeDefinitions(
  field: DescriptorFieldFormat,
  definitions: Record<string, DescriptorFieldFormat>,
): { merged: DescriptorFieldFormat; warnings: string[] } {
  const warnings: string[] = [];

  if (!field.$ref) {
    return { merged: field, warnings };
  }

  const name = extractDefinitionName(field.$ref);
  if (!name) {
    warnings.push(`Unsupported display definition reference '${field.$ref}'`);
    return { merged: field, warnings };
  }

  const def = definitions[name];
  if (!def) {
    warnings.push(`Unknown display definition reference '${field.$ref}'`);
    return { merged: field, warnings };
  }

  return {
    merged: {
      path: field.path ?? def.path,
      value: field.value ?? def.value,
      label: field.label ?? def.label,
      format: field.format ?? def.format,
      params: mergeParams(def.params ?? {}, field.params ?? {}),
      visible: field.visible ?? def.visible,
      separator: field.separator ?? def.separator,
      encryption: field.encryption ?? def.encryption,
      name: field.name ?? def.name,
      switch: field.switch ?? def.switch,
      interaction: field.interaction ?? def.interaction,
    },
    warnings,
  };
}

/**
 * Resolve a field's value using its `value` (literal) or `path` property.
 *
 * `value` strings that begin with `$.metadata.` are resolved via the path
 * resolver so that descriptors can reuse constants declared under
 * `metadata.constants` (or other metadata fields) as field values.
 */
export function resolveFieldValue(
  field: DescriptorFieldFormat,
  resolvePath: ResolvePath,
): ArgumentValue | BytesSliceValue | undefined {
  if (field.value !== undefined) {
    if (
      typeof field.value === "string" &&
      field.value.startsWith("$.metadata.")
    ) {
      return resolvePath(field.value);
    }
    return toArgumentValue(field.value);
  }
  if (field.path !== undefined) return resolvePath(field.path);
  return undefined;
}

function extractDefinitionName(reference: string): string | undefined {
  const prefix = "$.display.definitions.";
  if (reference.startsWith(prefix)) {
    return reference.slice(prefix.length);
  }
  return undefined;
}

function mergeParams(
  base: DescriptorFieldFormatParams,
  overlay: DescriptorFieldFormatParams,
): DescriptorFieldFormatParams {
  const merged: DescriptorFieldFormatParams = { ...base };
  for (const [key, value] of Object.entries(overlay)) {
    if (value !== null && value !== undefined) {
      (merged as Record<string, unknown>)[key] = value;
    }
  }
  return merged;
}

/**
 * Resolves an ERC-7730 container path for an EVM transaction.
 * Handles @.from, @.value, @.to, @.chainId as per the spec.
 */
export function resolveTransactionPath(
  path: string,
  tx: Transaction,
): ArgumentValue | undefined {
  switch (path) {
    case "@.from":
      if (!tx.from) return undefined;
      return { type: "address", bytes: hexToBytes(tx.from) };
    case "@.value":
      if (tx.value === undefined) return undefined;
      return { type: "uint", value: tx.value };
    case "@.to":
      return { type: "address", bytes: hexToBytes(tx.to) };
    case "@.chainId":
      return { type: "uint", value: BigInt(tx.chainId) };
    default:
      return undefined;
  }
}

/**
 * Resolves an ERC-7730 container path for EIP-712 typed data.
 * @.from → signer account, @.to → verifyingContract, @.chainId → domain.chainId.
 */
export function resolveTypedDataPath(
  path: string,
  typedData: TypedData,
): ArgumentValue | undefined {
  switch (path) {
    case "@.from":
      return { type: "address", bytes: hexToBytes(typedData.account) };
    case "@.to":
      if (!typedData.domain.verifyingContract) return undefined;
      return {
        type: "address",
        bytes: hexToBytes(typedData.domain.verifyingContract),
      };
    case "@.chainId": {
      const chainId = parseChainId(typedData.domain.chainId);
      if (chainId === undefined) return undefined;
      return { type: "uint", value: BigInt(chainId) };
    }
    default:
      return undefined;
  }
}

/**
 * Resolve a metadata value by dot-path pointer (e.g. "$.metadata.enums.OrderType").
 */
export function resolveMetadataValue(
  metadata: DescriptorMetadata | undefined,
  pointer: string,
): unknown {
  const prefix = "$.metadata.";
  if (!pointer.startsWith(prefix)) {
    return undefined;
  }

  const rest = pointer.slice(prefix.length);
  let current: unknown = metadata;

  for (const segment of rest.split(".")) {
    if (current === null || typeof current !== "object") {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }

  return current;
}

/**
 * Look up `key` in the object that `pointer` resolves to, e.g. an enum or a
 * map's `values`. The exact key is tried first, then a case-insensitive
 * match, so capitalized enum keys and checksummed address keys still match.
 */
export function resolveMetadataEntry(
  metadata: DescriptorMetadata | undefined,
  pointer: string,
  key: string,
): unknown {
  const entries = resolveMetadataValue(metadata, pointer);
  if (!entries || typeof entries !== "object") return undefined;

  const map = entries as Record<string, unknown>;
  if (map[key] !== undefined) return map[key];

  const lowerKey = key.toLowerCase();
  for (const [k, v] of Object.entries(map)) {
    if (k.toLowerCase() === lowerKey) return v;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Interpolation
// ---------------------------------------------------------------------------

/**
 * Interpolate {placeholder} tokens in a template string from a values map.
 */
export function interpolateTemplate(
  template: string,
  values: Map<string, string>,
): string {
  let output = "";
  let i = 0;

  while (i < template.length) {
    const ch = template[i];
    if (ch === "{") {
      // Escaped {{ → literal {
      if (template[i + 1] === "{") {
        output += "{";
        i += 2;
        continue;
      }
      let placeholder = "";
      i++;
      let closed = false;
      while (i < template.length) {
        if (template[i] === "}") {
          closed = true;
          i++;
          break;
        }
        placeholder += template[i];
        i++;
      }
      if (!closed) {
        throw new Error("Unclosed placeholder in interpolated intent");
      }
      const key = placeholder.trim();
      if (key.length === 0) {
        throw new Error("Empty placeholder in interpolated intent");
      }
      const value = values.get(stripStructuredRootPrefix(key));
      if (value === undefined) {
        throw new Error(`Missing interpolated value for '${key}'`);
      }
      output += value;
    } else if (ch === "}" && template[i + 1] === "}") {
      // Escaped }} → literal }
      output += "}";
      i += 2;
    } else {
      output += ch;
      i++;
    }
  }

  return output;
}

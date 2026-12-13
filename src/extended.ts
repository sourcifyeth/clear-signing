/**
 * The ERC-7730 2.2.0 field kinds: `customEncoding`, `switch` and
 * `interaction`. Errors are thrown as {@link FormatError}.
 */

import type {
  DescriptorFieldFormat,
  DescriptorFieldGroup,
  DescriptorInteraction,
  DescriptorLayoutNode,
  DescriptorOperation,
  DescriptorSwitch,
  DescriptorSwitchCase,
  DisplayField,
  DisplayFieldGroup,
  Transaction,
} from "./types.js";
import type {
  ArgumentValue,
  BytesSliceValue,
  ResolvePath,
} from "./descriptor.js";
import { isFieldGroup, resolvedToAddress } from "./descriptor.js";
import { FormatError, invalidDescriptor, invalidForInput } from "./errors.js";
import type { FieldContext, Item } from "./fields.js";
import { childContext, processFields, processSingleField } from "./fields.js";
import { decodeArgumentList, parseFunctionSignatureKey } from "./calldata.js";
import type { LayoutTree } from "./layout.js";
import {
  decodeLayout,
  entrySchema,
  readPrimitive,
  validateLayout,
} from "./layout.js";
import { storeKey } from "./scope.js";
import { applyMask, selectCase } from "./switch.js";
import { encodeCall } from "./builder.js";
import { resolveEnumLabel } from "./formatters.js";
import { bytesToHex, toChecksumAddress, warn } from "./utils.js";

function pathOf(field: DescriptorFieldFormat): string {
  return field.path ?? invalidDescriptor(`'${field.label}' needs a path`);
}

function engineOf(ctx: FieldContext) {
  return (
    ctx.engine ??
    invalidDescriptor("This field kind is only supported for calldata")
  );
}

function requireKey(path: string, ctx: FieldContext): string {
  const key = storeKey(path, ctx.scope, engineOf(ctx).store);
  return key ?? invalidForInput(`Path '${path}' does not exist`);
}

function requireValue(
  path: string,
  ctx: FieldContext,
): ArgumentValue | BytesSliceValue {
  return (
    ctx.resolvePath(path) ?? invalidForInput(`Path '${path}' does not exist`)
  );
}

function requireBytes(path: string, ctx: FieldContext): Uint8Array {
  const value = requireValue(path, ctx);
  if (value.type !== "bytes" && value.type !== "bytes-slice") {
    invalidDescriptor(`'${path}' is not a byte string`);
  }
  return value.bytes;
}

// ---------------------------------------------------------------------------
// customEncoding
// ---------------------------------------------------------------------------

function decodeAt(
  layout: DescriptorLayoutNode,
  buffer: Uint8Array,
  key: string,
  ctx: FieldContext,
): LayoutTree {
  const engine = engineOf(ctx);
  const tree = decodeLayout(layout, buffer, key, engine.store, {
    length: (path, objectKey) =>
      childContext(ctx, {
        ...ctx.scope,
        local: objectKey,
        tilde: objectKey,
        bundle: undefined,
      }).resolvePath(path) as ArgumentValue | undefined,
    output: (entry, value) => {
      if (entry.format !== "enum") return value;
      if (value.type !== "uint" && value.type !== "bool") return value;
      const masked = entry.params?.mask
        ? applyMask(value, entry.params.mask)
        : value;
      const label = resolveEnumLabel(
        { params: entry.params },
        masked,
        ctx.metadata,
      );
      // An enum that is only shown may miss; the row then warns.
      if (label === undefined) return value;
      return toValue(label);
    },
  });
  markInline(tree, ctx);
  return tree;
}

/** Remember the entries that display themselves, for the mixing rule. */
function markInline(tree: LayoutTree, ctx: FieldContext): void {
  if (tree.kind === "sequence") {
    for (const item of tree.items) markInline(item, ctx);
    return;
  }
  if (tree.kind !== "object") return;
  for (const { entry, tree: child } of tree.entries) {
    if (
      entry.label !== undefined ||
      entry.format !== undefined ||
      entry.params !== undefined ||
      entry.visible !== undefined
    ) {
      engineOf(ctx).inlineKeys.add(child.key);
    }
    markInline(child, ctx);
  }
}

/** Decode the `customEncoding` fields up front: later paths may read them. */
export function predecode(
  fields: (DescriptorFieldFormat | DescriptorFieldGroup)[],
  ctx: FieldContext,
): void {
  if (!ctx.engine) return;
  for (const field of fields) {
    if (isFieldGroup(field) || field.format !== "customEncoding") continue;
    const base = pathOf(field);
    const layout = field.params as unknown as DescriptorLayoutNode;
    const paths = base.endsWith(".[]")
      ? Array.from({ length: ctx.getArrayLength(base.slice(0, -3)) }, (_, i) =>
          base.replace(".[]", `.[${i}]`),
        )
      : [base];
    for (const path of paths) {
      const key = requireKey(path, ctx);
      ctx.engine.layouts.set(
        key,
        decodeAt(layout, requireBytes(path, ctx), key, ctx),
      );
    }
  }
}

export async function renderCustomEncoding(
  field: DescriptorFieldFormat,
  ctx: FieldContext,
): Promise<Item[]> {
  const tree = engineOf(ctx).layouts.get(requireKey(pathOf(field), ctx));
  if (!tree) invalidDescriptor(`'${field.path}' was not decoded`);
  if (field.visible === "never") return [];
  const items = await renderTree(tree, ctx);
  if (items.length === 0 || field.label === undefined) return items;
  return [{ label: field.label, fields: items }];
}

async function renderTree(
  tree: LayoutTree,
  ctx: FieldContext,
): Promise<Item[]> {
  const items: Item[] = [];
  if (tree.kind === "sequence") {
    for (let i = 0; i < tree.items.length; i++) {
      const rows = await renderTree(
        tree.items[i],
        childContext(ctx, { ...ctx.scope, index: i }),
      );
      if (rows.length > 0) items.push({ fields: rows });
    }
    return items;
  }
  if (tree.kind !== "object") return items;

  const inner = childContext(
    ctx,
    { ...ctx.scope, local: tree.key, tilde: tree.key, bundle: undefined },
    { synthetic: true },
  );
  for (const { entry, tree: child } of tree.entries) {
    if (child.kind !== "value") {
      const rows = await renderTree(child, inner);
      if (rows.length > 0) {
        if (entry.label === undefined) items.push(...rows);
        else items.push({ label: entry.label, fields: rows });
      }
      continue;
    }
    const shown =
      entry.label !== undefined ||
      entry.format !== undefined ||
      // A `mustMatch` is checked here; it never adds a row.
      (typeof entry.visible === "object" && "mustMatch" in entry.visible);
    if (!shown || entry.visible === "never") continue;

    const label = entry.label ?? entry.name;
    const value = engineOf(ctx).store.values.get(child.key);
    if (entry.format === "enum" && value?.type === "string") {
      items.push({
        label,
        value: value.value,
        fieldType: entrySchema(entry).type === "packed_bool" ? "bool" : "uint",
        format: "enum",
      });
      continue;
    }
    const result = await processSingleField(
      {
        path: `~.${entry.name}`,
        label,
        format: entry.format ?? "raw",
        params: entry.params,
        visible: entry.visible,
      },
      inner,
    );
    if ("warnings" in result) throwWarnings(result.warnings);
    else items.push(...result.items);
  }
  return items;
}

function throwWarnings(warnings: { code: string; message: string }[]): never {
  throw new FormatError(warnings[0].code as never, warnings[0].message);
}

// ---------------------------------------------------------------------------
// switch
// ---------------------------------------------------------------------------

/**
 * The value a `switch` (without its cases) dispatches on, and how many bytes
 * of the payload a layout node read to get it.
 */
function dispatchValue(
  expression: DescriptorSwitch["expression"],
  payloadPath: string,
  ctx: FieldContext,
): { value: ArgumentValue | BytesSliceValue; consumed: number } {
  if (typeof expression === "object" && "type" in expression) {
    validateLayout(expression);
    if (expression.type === "object" || expression.type === "sequence") {
      invalidDescriptor("A switch expression must be a primitive node");
    }
    if (expression.type === "packed_int") {
      invalidDescriptor("A switch expression cannot be signed");
    }
    const buffer = requireBytes(payloadPath, ctx);
    const { value, end } = readPrimitive(expression, buffer, 0, () => {
      if (expression.type !== "packed_bytes") return 0;
      if (expression.length !== undefined) return expression.length;
      return invalidDescriptor("A switch expression needs a fixed length");
    });
    return { value, consumed: end };
  }

  const { path, mask } =
    typeof expression === "string"
      ? { path: expression, mask: undefined }
      : expression;
  const value = requireValue(path, ctx);
  if (value.type === "int") {
    invalidDescriptor("A switch expression cannot be signed");
  }
  rejectEnumLabel(value, path);
  return { value: mask ? applyMask(value, mask) : value, consumed: 0 };
}

/**
 * A `switch` or `operation` compares numbers. Given an `enum` label it would
 * fall to `$default`, which could show a delegatecall as a call.
 */
function rejectEnumLabel(
  value: ArgumentValue | BytesSliceValue,
  path: string,
): void {
  if ("enumLabel" in value && value.enumLabel) {
    invalidDescriptor(`'${path}' reads an enum label`);
  }
}

export function matchCase(
  spec: DescriptorSwitch,
  payloadPath: string,
  ctx: FieldContext,
): { found: DescriptorSwitchCase; consumed: number } {
  const { value, consumed } = dispatchValue(spec.expression, payloadPath, ctx);
  const result = selectCase(spec.cases ?? {}, value);
  if (result === undefined || result === "reject") {
    const shown =
      "bytes" in value ? bytesToHex(value.bytes) : String(value.value);
    throw new FormatError(
      "REJECTED_BY_DESCRIPTOR",
      `The descriptor does not allow displaying the value ${shown}`,
    );
  }
  return { found: result, consumed };
}

/** The path of the payload without the bytes a layout node read as its tag. */
function afterTag(path: string, consumed: number, ctx: FieldContext): string {
  if (consumed === 0) return path;
  const engine = engineOf(ctx);
  const key = `${requireKey(path, ctx)}~${engine.cases++}`;
  const bytes = requireBytes(path, ctx).slice(consumed);
  engine.store.values.set(key, { type: "bytes", bytes });
  return `#.${key}`;
}

interface TupleCase {
  intent?: string;
  fields?: (DescriptorFieldFormat | DescriptorFieldGroup)[];
}

export async function renderSwitch(
  field: DescriptorFieldFormat,
  ctx: FieldContext,
  spec: DescriptorSwitch | undefined = field.switch,
): Promise<Item[]> {
  if (!spec) invalidDescriptor("Missing switch");
  if (field.format !== undefined || field.interaction !== undefined) {
    invalidDescriptor("A field with switch cannot have format or interaction");
  }
  const match = matchCase(spec, pathOf(field), ctx);
  const found = match.found as Record<string, unknown>;
  const path = afterTag(pathOf(field), match.consumed, ctx);

  if (found.switch) {
    return renderSwitch(
      { ...field, path },
      ctx,
      found.switch as DescriptorSwitch,
    );
  }

  const tupleKey = Object.keys(found).find((k) => k.startsWith("("));
  if (tupleKey !== undefined) {
    const parsed = parseFunctionSignatureKey(`_(${tupleKey})`);
    const [input] = parsed?.inputs ?? [];
    if (!input || parsed?.inputs.length !== 1) {
      invalidDescriptor(`Bad tuple type '${tupleKey}'`);
    }
    const engine = engineOf(ctx);
    const caseKey = `${requireKey(path, ctx)}~${engine.cases++}`;
    const buffer = requireBytes(path, ctx);
    try {
      decodeArgumentList(
        input.type === "tuple" ? (input.components ?? []) : [input],
        buffer,
        caseKey,
        engine.store,
      );
    } catch {
      invalidForInput(`'${path}' does not decode as ${tupleKey}`);
    }
    const { intent, fields } = found[tupleKey] as TupleCase;
    const inner = childContext(ctx, {
      ...ctx.scope,
      local: caseKey,
      tilde: caseKey,
      bundle: undefined,
    });
    const items = await processFields(fields ?? [], inner);
    return [{ label: field.label, intent, fields: items }];
  }

  if (found.format === "customEncoding") {
    const engine = engineOf(ctx);
    const caseKey = `${requireKey(path, ctx)}~${engine.cases++}`;
    const tree = decodeAt(
      found.params as DescriptorLayoutNode,
      requireBytes(path, ctx),
      caseKey,
      ctx,
    );
    const items = await renderTree(tree, ctx);
    if (items.length === 0 || field.label === undefined) return items;
    return [{ label: field.label, fields: items }];
  }

  if (typeof found.format === "string") {
    // `~` stays the enclosing structure here: the payload of a plain format
    // has no members, and params usually need a sibling such as a token.
    const result = await processSingleField(
      {
        path,
        label: field.label ?? (found.label as string | undefined),
        format: found.format as DescriptorFieldFormat["format"],
        params: found.params as DescriptorFieldFormat["params"],
        visible: field.visible,
      },
      childContext(ctx, ctx.scope, { synthetic: true, coerce: true }),
    );
    if ("warnings" in result) throwWarnings(result.warnings);
    else return result.items;
  }

  if (typeof found.label === "string") {
    const warning = found.intent === "warning";
    return [
      {
        label: field.label ?? "Note",
        value: found.label,
        fieldType: "string",
        format: "raw",
        ...(warning && {
          warning: warn("REJECTED_BY_DESCRIPTOR", found.label),
        }),
      } satisfies DisplayField,
    ];
  }

  return invalidDescriptor("Unrecognised switch case");
}

// ---------------------------------------------------------------------------
// calldata `operation` and `interaction`
// ---------------------------------------------------------------------------

export function resolveOperation(
  operation: DescriptorOperation,
  resolvePath: ResolvePath,
): string {
  const known = ["CALL", "DELEGATECALL", "CREATE", "CREATE2", "CALLCODE"];
  let result: string | undefined;
  if (typeof operation === "string") {
    result = operation;
  } else {
    const value = resolvePath(operation.expression);
    if (!value) {
      invalidDescriptor(`No value for operation '${operation.expression}'`);
    }
    rejectEnumLabel(value, operation.expression);
    result = selectCase(operation.cases, value);
    if (result === undefined) {
      invalidForInput("The operation value matches no case");
    }
  }
  if (!known.includes(result)) {
    invalidDescriptor(`Unknown operation '${result}'`);
  }
  return result;
}

function rawArgument(path: string, ctx: FieldContext): unknown {
  const value = ctx.resolvePath(path);
  if (!value) {
    const length = ctx.getArrayLength(path);
    if (length === 0 && !engineOf(ctx).store.arrayLengths.has(path)) {
      invalidForInput(`Path '${path}' does not exist`);
    }
    return Array.from({ length }, (_, i) => rawArgument(`${path}.[${i}]`, ctx));
  }
  switch (value.type) {
    case "uint":
    case "int":
      return value.value;
    case "bool":
    case "string":
      return value.value;
    case "address":
      return toChecksumAddress(value.bytes);
    default:
      return bytesToHex(value.bytes);
  }
}

export async function renderInteraction(
  field: DescriptorFieldFormat,
  ctx: FieldContext,
): Promise<Item[]> {
  const spec: DescriptorInteraction =
    field.interaction ?? invalidDescriptor("Missing interaction");
  if (field.format !== undefined) {
    invalidDescriptor("A field with interaction cannot have format");
  }
  if (!spec.signature || !spec.args) {
    invalidDescriptor("interaction needs signature and args");
  }
  for (const [a, b] of [
    [spec.amount, spec.amountPath],
    [spec.spender, spec.spenderPath],
  ]) {
    if (a !== undefined && b !== undefined) {
      invalidDescriptor("interaction sets a value and its path");
    }
  }

  const callee =
    spec.callee ??
    (spec.calleePath
      ? toAddress(requireValue(spec.calleePath, ctx))
      : invalidDescriptor("interaction needs callee or calleePath"));
  const args = spec.args.map((arg) =>
    arg.path !== undefined ? rawArgument(arg.path, ctx) : arg.value,
  );
  const data = encodeCall(spec.signature, args);
  if (data === undefined) {
    invalidDescriptor(`Cannot encode '${spec.signature}' from args`);
  }

  const amount = spec.amountPath
    ? requireValue(spec.amountPath, ctx)
    : undefined;
  if (amount && amount.type !== "uint") {
    invalidDescriptor("interaction amount must be an unsigned integer");
  }
  const self = toAddress(requireValue("@.to", ctx));
  const tx: Transaction = {
    chainId: ctx.chainId ?? invalidForInput("Missing chain id"),
    to: callee,
    data,
    value: amount?.value ?? BigInt(spec.amount ?? 0),
    from: spec.spenderPath
      ? toAddress(requireValue(spec.spenderPath, ctx))
      : (spec.spender ?? self),
  };
  const operation = resolveOperation(spec.operation ?? "CALL", ctx.resolvePath);
  const display = ctx.formatEmbeddedCalldata
    ? await ctx.formatEmbeddedCalldata(tx)
    : {};

  return [
    {
      label: field.label ?? "Call",
      value: data,
      fieldType: "bytes",
      format: "interaction",
      embeddedCalldata: { display, callee, operation },
    },
  ];
}

function toAddress(value: ArgumentValue | BytesSliceValue): string {
  const address = resolvedToAddress(value);
  if (!address) invalidForInput("Expected an address");
  return toChecksumAddress(address.bytes);
}

/** An entry's enum label as a value that paths can read. */
function toValue(label: string): ArgumentValue {
  if (/^0x([0-9a-fA-F]{2})*$/.test(label)) {
    const bytes = new Uint8Array((label.length - 2) / 2);
    bytes.forEach((_, i) => {
      bytes[i] = parseInt(label.slice(2 + i * 2, 4 + i * 2), 16);
    });
    return { type: "bytes", bytes, enumLabel: true };
  }
  return { type: "string", value: label, enumLabel: true };
}

export type { DisplayFieldGroup };

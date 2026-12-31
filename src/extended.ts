/**
 * The ERC-7730 2.2.0 field kinds: `customEncoding`, `switch` and
 * `interaction`. Errors are thrown as {@link FormatError}.
 */

import type {
  DescriptorFieldFormat,
  DescriptorFieldGroup,
  DescriptorFieldFormatParams,
  DescriptorLayoutNode,
  DescriptorMapReference,
  DescriptorOperation,
  DescriptorSwitch,
  DescriptorSwitchCase,
  DisplayField,
  DisplayFieldGroup,
} from "./types.js";
import type {
  ArgumentValue,
  BytesSliceValue,
  ResolvePath,
} from "./descriptor.js";
import {
  isFieldGroup,
  resolvedToAddress,
  resolveMetadataValue,
} from "./descriptor.js";
import { FormatError, invalidDescriptor, invalidForInput } from "./errors.js";
import type { FieldContext, Item } from "./fields.js";
import {
  childContext,
  parseByteSlice,
  processFields,
  processSingleField,
  resolveParamMapReferences,
} from "./fields.js";
import { decodeArgumentList, parseFunctionSignatureKey } from "./calldata.js";
import type { LayoutTree } from "./layout.js";
import {
  decodeLayout,
  entrySchema,
  isComplexNode,
  readPrimitive,
  validateLayout,
} from "./layout.js";
import { storeKey } from "./scope.js";
import { applyMask, selectCase } from "./switch.js";
import { encodeCall } from "./builder.js";
import { resolveChainId } from "./formatters.js";
import { formatNestedCall, hiddenDelegatecalls } from "./nested.js";
import {
  bytesToHex,
  isAddressString,
  parseAmount,
  toChecksumAddress,
  warn,
} from "./utils.js";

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
  const length = (path: string, objectKey: string | undefined) =>
    childContext(ctx, {
      ...ctx.scope,
      local: objectKey,
      tilde: objectKey,
    }).resolvePath(path) as ArgumentValue | undefined;
  const tree = decodeLayout(layout, buffer, key, engine.store, length);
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

/** The path without its root, with every index and slice as `[]`. */
function addressOf(path: string): string {
  return path.replace(/^[#~]\./, "").replace(/\.\[[^\]]*\]/g, ".[]");
}

/** Paths of the display fields in a list, also of those inside groups. */
function displayedPaths(
  fields: (DescriptorFieldFormat | DescriptorFieldGroup)[],
): string[] {
  return fields.flatMap((field) => {
    if (!isFieldGroup(field)) {
      return field.path === undefined ? [] : [addressOf(field.path)];
    }
    const prefix = field.path === undefined ? "" : `${addressOf(field.path)}.`;
    return displayedPaths(field.fields ?? []).flatMap((path) => [
      path,
      prefix + path,
    ]);
  });
}

/**
 * Every decoded value must be shown or explicitly hidden, so that the user
 * signs nothing that the descriptor silently leaves out.
 */
function requireShown(
  node: DescriptorLayoutNode,
  path: string,
  addressed: string[],
  hidden = false,
): void {
  const isAddressed = (path: string) =>
    addressed.some((a) =>
      [a, a.replace(/\.\[\]$/, "")].some(
        (p) => p === path || p.endsWith(`.${path}`),
      ),
    );
  if (node.type === "sequence") {
    const { element } = node;
    if (isComplexNode(element)) {
      requireShown(element, `${path}.[]`, addressed, hidden);
    } else if (!hidden && !addressed.some((a) => a.endsWith(`${path}.[]`))) {
      invalidDescriptor(
        `The elements of '${path}' are neither shown nor hidden`,
      );
    }
    return;
  }
  if (node.type !== "object") return;
  for (const entry of node.entries) {
    const at = `${path}.${entry.name}`;
    const schema = entrySchema(entry);
    const { visible } = entry;
    if (isComplexNode(schema)) {
      requireShown(schema, at, addressed, hidden || visible === "never");
    } else if (
      entry.label === undefined &&
      entry.format === undefined &&
      visible !== "never" &&
      !(typeof visible === "object" && "mustMatch" in visible) &&
      !isAddressed(at)
    ) {
      invalidDescriptor(`Entry '${at}' is neither shown nor hidden`);
    }
  }
}

/**
 * Decode the `customEncoding` fields up front: later paths may read them.
 * Returns the context for processing the fields.
 */
export function predecode(
  fields: (DescriptorFieldFormat | DescriptorFieldGroup)[],
  ctx: FieldContext,
): FieldContext {
  if (!ctx.engine) return ctx;
  const addressed = [...(ctx.addressed ?? []), ...displayedPaths(fields)];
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
    requireShown(layout, addressOf(base), addressed, field.visible === "never");
  }
  return { ...ctx, addressed };
}

/** True if an entry of the layout can describe a delegatecall. */
function hasOperation(node: DescriptorLayoutNode): boolean {
  if (node.type === "sequence") return hasOperation(node.element);
  if (node.type !== "object") return false;
  return node.entries.some(
    (entry) =>
      entry.params?.operation !== undefined || hasOperation(entrySchema(entry)),
  );
}

export async function renderCustomEncoding(
  field: DescriptorFieldFormat,
  ctx: FieldContext,
  hide = false,
): Promise<Item[]> {
  const tree = engineOf(ctx).layouts.get(requireKey(pathOf(field), ctx));
  if (!tree) invalidDescriptor(`'${field.path}' was not decoded`);
  const layout = field.params as unknown as DescriptorLayoutNode;
  if (hide && !hasOperation(layout)) return [];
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
      const rows = await renderTree(tree.items[i], ctx);
      if (rows.length > 0) items.push({ fields: rows });
    }
    return items;
  }
  if (tree.kind !== "object") return items;

  const inner = childContext(
    ctx,
    { ...ctx.scope, local: tree.key, tilde: tree.key },
    { synthetic: true },
  );
  for (const { entry, tree: child } of tree.entries) {
    if (child.kind !== "value") {
      let rows = await renderTree(child, inner);
      if (entry.visible === "never") {
        rows = hiddenDelegatecalls(rows, ctx.resolvePath);
      }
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
    if (!shown) continue;

    const label = entry.label ?? entry.name;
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
  return { value: mask ? applyMask(value, mask) : value, consumed: 0 };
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

/** Decodes the bytes at `path` as `abi.decode` does and shows them. */
async function renderTuple(
  field: DescriptorFieldFormat,
  path: string,
  tupleKey: string,
  { intent, fields }: TupleCase,
  ctx: FieldContext,
): Promise<Item[]> {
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
      true,
    );
  } catch {
    invalidForInput(`'${path}' does not decode as ${tupleKey}`);
  }
  const inner = childContext(ctx, {
    ...ctx.scope,
    local: caseKey,
    tilde: caseKey,
  });
  const items = await processFields(fields ?? [], inner);
  return [{ label: field.label, intent, fields: items }];
}

export async function renderAbi(
  field: DescriptorFieldFormat,
  ctx: FieldContext,
): Promise<Item[]> {
  const { type, ...spec } = (field.params ?? {}) as { type?: string };
  if (!type?.startsWith("(")) invalidDescriptor("`abi` needs a tuple type");
  return renderTuple(field, pathOf(field), type, spec as TupleCase, ctx);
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
    return renderTuple(
      field,
      path,
      tupleKey,
      found[tupleKey] as TupleCase,
      ctx,
    );
  }

  if (found.format === "customEncoding") {
    const engine = engineOf(ctx);
    const caseKey = `${requireKey(path, ctx)}~${engine.cases++}`;
    const layout = found.params as DescriptorLayoutNode;
    const tree = decodeAt(layout, requireBytes(path, ctx), caseKey, ctx);
    requireShown(layout, "~", []);
    const items = await renderTree(tree, ctx);
    if (items.length === 0 || field.label === undefined) return items;
    return [{ label: field.label, fields: items }];
  }

  if (found.format === "abi") {
    invalidDescriptor("A switch case uses a tuple type instead of `abi`");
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
  const known = ["CALL", "DELEGATECALL"];
  let result: string | undefined;
  if (typeof operation === "string") {
    result = operation;
  } else {
    const value = resolvePath(operation.expression);
    if (!value) {
      invalidDescriptor(`No value for operation '${operation.expression}'`);
    }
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

function rawArgument(path: string, type: string, ctx: FieldContext): unknown {
  // A constant is a literal: it has no type of its own.
  if (path.startsWith("$.") && !parseByteSlice(path)) {
    return resolveMetadataValue(ctx.metadata, path);
  }
  const value = ctx.resolvePath(path);
  if (!value) {
    const length = ctx.getArrayLength(path);
    const { arrayLengths } = engineOf(ctx).store;
    if (length === 0 && !arrayLengths.has(requireKey(path, ctx))) {
      invalidForInput(`Path '${path}' does not exist`);
    }
    return Array.from({ length }, (_, i) =>
      rawArgument(`${path}.[${i}]`, type, ctx),
    );
  }
  if (value.type === "bytes-slice" && value.short) {
    invalidForInput(`The value is too short for '${path}'`);
  }
  // These would encode, but the parameter does not take such a value.
  const base = type.replace(/\[.*/, "");
  if (
    (value.type === "string") !== (base === "string") ||
    (value.type === "address" && /^(u?int|bytes)\d*$/.test(base))
  ) {
    invalidForInput(`'${path}' cannot be used as ${type}`);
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
  const written = field.interaction ?? invalidDescriptor("Missing interaction");
  const { signature, args: argSpecs, ...callParams } = written;
  if (field.format !== undefined) {
    invalidDescriptor("A field with interaction cannot have format");
  }
  if (!signature || !argSpecs) {
    invalidDescriptor("interaction needs signature and args");
  }
  const resolved = resolveParamMapReferences(
    { params: callParams as DescriptorFieldFormatParams, label: field.label },
    ctx.resolvePath,
    ctx.metadata,
  );
  if ("warning" in resolved) throwWarnings([resolved.warning]);
  // Every map reference is now a constant.
  const spec = resolved.params as {
    [K in keyof typeof callParams]: Exclude<
      (typeof callParams)[K],
      DescriptorMapReference
    >;
  };
  for (const [a, b] of [
    [spec.amount, spec.amountPath],
    [spec.spender, spec.spenderPath],
    [spec.chainId, spec.chainIdPath],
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
  const inputs = parseFunctionSignatureKey(signature)?.inputs;
  if (inputs?.length !== argSpecs.length) {
    invalidDescriptor(`args do not match '${signature}'`);
  }
  const args = argSpecs.map((arg, i) => {
    if (arg.path !== undefined) {
      return rawArgument(arg.path, inputs[i].type, ctx);
    }
    const literal = resolveParamMapReferences(
      {
        params: { value: arg.value } as DescriptorFieldFormatParams,
        label: field.label,
      },
      ctx.resolvePath,
      ctx.metadata,
    );
    if ("warning" in literal) throwWarnings([literal.warning]);
    return (literal.params as { value: unknown }).value;
  });
  const data = encodeCall(signature, args);
  if (data === undefined) {
    invalidForInput(`Cannot encode '${signature}' from args`);
  }

  const atPath =
    spec.amountPath === undefined
      ? undefined
      : requireValue(spec.amountPath, ctx);
  const amount = atPath
    ? atPath.type === "uint" && atPath.value
    : spec.amount === undefined
      ? undefined
      : (parseAmount(spec.amount) ?? false);
  if (amount === false) {
    invalidDescriptor("interaction amount must be an unsigned integer");
  }
  if (spec.spender !== undefined && !isAddressString(String(spec.spender))) {
    invalidDescriptor("interaction spender must be an address");
  }
  const chain = resolveChainId({ params: resolved.params }, ctx.resolvePath);
  const chainId = chain.hasChainIdParam ? chain.value : ctx.chainId;
  const { embedded, warning } = await formatNestedCall(
    {
      chainId: chainId ?? invalidForInput("Missing chain id"),
      callee,
      data,
      operation: resolveOperation(spec.operation ?? "CALL", ctx.resolvePath),
      amount,
      spender:
        spec.spenderPath === undefined
          ? spec.spender
          : toAddress(requireValue(spec.spenderPath, ctx)),
    },
    ctx.resolvePath,
    ctx.formatEmbeddedCalldata,
  );
  if (chainId !== ctx.chainId) embedded.chainId = chainId;

  return [
    {
      label: field.label ?? "Call",
      value: data,
      fieldType: "bytes",
      format: "interaction",
      embeddedCalldata: embedded,
      ...(warning && { warning }),
    },
  ];
}

function toAddress(value: ArgumentValue | BytesSliceValue): string {
  const address = resolvedToAddress(value);
  if (!address) invalidForInput("Expected an address");
  return toChecksumAddress(address.bytes);
}

export type { DisplayFieldGroup };

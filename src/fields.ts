/**
 * Field processing pipeline: iterates format fields, merges definitions,
 * resolves values, renders each field, and builds DisplayField arrays.
 *
 * Used by both calldata and EIP-712 engines via applyFieldFormats().
 */

import type {
  DecryptedValueResult,
  DescriptorFieldEncryption,
  DescriptorFieldFormat,
  DescriptorFieldFormatParams,
  DescriptorFieldFormatType,
  DescriptorFieldGroup,
  DescriptorFormatSpec,
  DescriptorMapReference,
  DescriptorMetadata,
  DescriptorOperation,
  DescriptorSwitch,
  DisplayField,
  DisplayFieldGroup,
  ExternalDataProvider,
  FieldType,
  FormatCalldata,
  Warning,
} from "./types.js";
import type {
  ArgumentValue,
  BaseResolvePath,
  BytesSliceValue,
  ResolvePath,
} from "./descriptor.js";
import {
  argumentValueEquals,
  argumentValueToBytes,
  bytesToAddressArgumentValue,
  fieldTypeForFormat,
  isFieldGroup,
  mergeDefinitions,
  resolveFieldValue,
  resolveMetadataValue,
  resolvedToAddress,
  stripStructuredRootPrefix,
  toArgumentValue,
} from "./descriptor.js";
import {
  bigIntToBytes,
  bytesEqual,
  bytesToAscii,
  bytesToHex,
  bytesToSignedBigInt,
  bytesToUnsignedBigInt,
  hexToBytes,
  stripLeadingZeros,
  toChecksumAddress,
  warn,
} from "./utils.js";
import type { RenderFieldResult } from "./formatters.js";
import { renderField } from "./formatters.js";
import { FormatError, invalidDescriptor, invalidForInput } from "./errors.js";
import {
  predecode,
  renderAbi,
  renderCustomEncoding,
  renderInteraction,
  renderSwitch,
  resolveOperation,
} from "./extended.js";
import type { LayoutTree } from "./layout.js";
import type { DecodedStore, Scope } from "./scope.js";
import { scopedResolvePath, storeKey, arrayLength } from "./scope.js";
import { hiddenDelegatecalls } from "./nested.js";
import { applyMask, selectEntry } from "./switch.js";

/** True for the formats that decode a value and show what is in it. */
function decodes(format: unknown): boolean {
  return format === "customEncoding" || format === "abi";
}

/** Callback to get the length of an array at a given container path. */
export type GetArrayLength = (path: string) => number;

/** What is needed beyond path lookup for the 2.2.0 field kinds (calldata). */
export interface Engine {
  store: DecodedStore;
  /** Answers the `@.` and `$.` roots. */
  base: BaseResolvePath;
  layouts: Map<string, LayoutTree>;
  /** Store keys of entries that display themselves. */
  inlineKeys: Set<string>;
  /** Counter giving each decoded switch case its own key. */
  cases: number;
  /** In a nested call, `@.from` can be a contract. */
  callerIsNotSender?: boolean;
}

export function createEngine(
  store: DecodedStore,
  base: BaseResolvePath,
): Engine {
  return {
    store,
    base,
    layouts: new Map(),
    inlineKeys: new Set(),
    cases: 0,
  };
}

/** One row, or a group of rows, of the display model. */
export type Item = DisplayField | DisplayFieldGroup;

/** Shared context threaded through all internal processing functions. */
export interface FieldContext {
  definitions: Record<string, DescriptorFieldFormat>;
  resolvePath: ResolvePath;
  getArrayLength: GetArrayLength;
  /** Set inside a group that holds a group. */
  inNestedGroup?: boolean;
  chainId: number | undefined;
  metadata: DescriptorMetadata | undefined;
  renderedValues: Map<string, string>;
  externalDataProvider?: ExternalDataProvider;
  formatEmbeddedCalldata?: FormatCalldata;
  engine?: Engine;
  scope: Scope;
  /** The field was made by the library, not written in the descriptor. */
  synthetic?: boolean;
  /** Read a byte string as whatever the format expects. */
  coerce?: boolean;
  /** Paths of the display fields that can address an entry, see `predecode`. */
  addressed?: string[];
}

/** The same context with paths resolved in another scope. */
export function childContext(
  ctx: FieldContext,
  scope: Scope,
  flags: Partial<Pick<FieldContext, "synthetic" | "coerce">> = {},
): FieldContext {
  const { engine } = ctx;
  const base: FieldContext = {
    ...ctx,
    scope,
    synthetic: flags.synthetic,
    coerce: flags.coerce,
  };
  if (!engine) return base;

  const resolve = scopedResolvePath(engine.store, scope, engine.base);
  const resolveSliced = buildSliceResolvePath(resolve);
  const noArraySlice = (path: string) =>
    invalidDescriptor(`A slice of an array is not supported: '${path}'`);
  const length = (path: string): number => {
    if (parseByteSlice(path)) noArraySlice(path);
    const key = storeKey(path, scope, engine.store);
    return key === undefined ? 0 : arrayLength(engine.store, key);
  };

  return {
    ...base,
    resolvePath: (path) => {
      // The bytes of a sequence are in the store too, but a slice of it
      // selects elements.
      const sliced = parseByteSlice(path);
      const key = sliced && storeKey(sliced.basePath, scope, engine.store);
      if (key && engine.layouts.get(key)?.kind === "sequence") {
        noArraySlice(path);
      }
      return resolveSliced(path);
    },
    getArrayLength: length,
  };
}

/**
 * Shared field formatting loop used by both calldata and EIP-712 engines.
 *
 * Iterates over format.fields, merges definitions, resolves values, renders
 * each field, and builds the DisplayField array. Returns either the fields
 * and rendered values, or warnings on failure.
 */
export async function applyFieldFormats(
  format: DescriptorFormatSpec,
  definitions: Record<string, DescriptorFieldFormat>,
  resolvePath: BaseResolvePath,
  getArrayLength: GetArrayLength,
  chainId: number | undefined,
  metadata: DescriptorMetadata | undefined,
  externalDataProvider?: ExternalDataProvider,
  formatEmbeddedCalldata?: FormatCalldata,
  engine?: Engine,
): Promise<
  | {
      fields: Item[];
      renderedValues: Map<string, string>;
    }
  | { warnings: Warning[] }
> {
  const renderedValues = new Map<string, string>();
  const root: FieldContext = {
    definitions,
    resolvePath: buildSliceResolvePath(resolvePath),
    getArrayLength,
    chainId,
    metadata,
    renderedValues,
    externalDataProvider,
    formatEmbeddedCalldata,
    engine,
    scope: {},
  };
  const ctx = engine ? childContext(root, {}) : root;

  try {
    const fields = await processFields(format.fields ?? [], ctx);
    return { fields, renderedValues };
  } catch (error) {
    if (error instanceof FormatError) {
      return { warnings: [warn(error.code, error.message)] };
    }
    throw error;
  }
}

/** Process the fields of a format or switch case. Throws {@link FormatError}. */
export async function processFields(
  fieldSpecs: (DescriptorFieldFormat | DescriptorFieldGroup)[],
  ctx: FieldContext,
): Promise<Item[]> {
  ctx = predecode(fieldSpecs, ctx);
  const items: Item[] = [];

  for (const fieldSpec of fieldSpecs) {
    let result: { items: Item[] } | { warnings: Warning[] };
    if (isFieldGroup(fieldSpec)) {
      const groupResult = needsScopedGroup(fieldSpec, ctx)
        ? await processScopedGroup(fieldSpec, ctx)
        : fieldSpec.path?.endsWith(".[]")
          ? await processGroupArrayPath(fieldSpec, ctx)
          : groupHasArrayChildren(fieldSpec)
            ? await processChildArrayPaths(fieldSpec, ctx)
            : await processStructGroup(fieldSpec, ctx);
      result =
        "warnings" in groupResult
          ? groupResult
          : { items: [groupResult.group] };
    } else if (fieldSpec.path?.includes(".[]")) {
      const { merged } = mergeDefinitions(fieldSpec, ctx.definitions);
      if (fieldSpec.visible === "never" && !mustProcess(merged)) continue;
      const arrayResult = await processArrayField(fieldSpec, ctx);
      result =
        "warnings" in arrayResult
          ? arrayResult
          : { items: nonEmpty(arrayResult.group) };
    } else {
      result = await processSingleField(fieldSpec, ctx);
    }
    if ("warnings" in result) {
      const [first] = result.warnings;
      throw new FormatError(first.code, first.message);
    }
    items.push(...result.items);
  }

  return items;
}

/**
 * True if the children need the group's prefix in the scope: a group inside a
 * group, a child that decodes its value, or one that uses a parallel array.
 * Only calldata has a scope; elsewhere a nested group stays unsupported.
 */
function needsScopedGroup(
  group: DescriptorFieldGroup,
  ctx: FieldContext,
): boolean {
  if (!ctx.engine) return false;
  const fields = group.fields ?? [];
  if (ctx.inNestedGroup === true || fields.some(isFieldGroup)) return true;
  if (group.path === undefined || groupHasArrayChildren(group)) return false;
  return fields.some(
    (field) =>
      !isFieldGroup(field) &&
      (field.switch !== undefined ||
        field.interaction !== undefined ||
        decodes(field.format) ||
        parallelArrays(field).length > 0),
  );
}

/**
 * A group whose children are resolved against its path: once, or once per
 * element when the path ends in `.[]`.
 */
async function processScopedGroup(
  group: DescriptorFieldGroup,
  ctx: FieldContext,
): Promise<{ group: DisplayFieldGroup } | { warnings: Warning[] }> {
  const isArray = group.path?.endsWith(".[]") === true;
  const basePath = parseGroupBasePath(group.path);
  const length = isArray ? ctx.getArrayLength(basePath) : 1;
  if (length === 0) {
    return {
      group: emptyArrayGroup(group.label, `Array at '${basePath}' is empty`),
    };
  }

  const { engine } = ctx;
  const key = engine && storeKey(basePath, ctx.scope, engine.store);
  if (key === undefined)
    invalidDescriptor(`No value at group path '${basePath}'`);

  const fields: Item[] = [];
  for (let i = 0; i < length; i++) {
    const local = isArray ? `${key}.[${i}]` : key;
    const scope = {
      ...ctx.scope,
      local,
      tilde: local,
      ...(isArray && { iteration: { index: i, length } }),
    };
    const step = childContext(ctx, scope);
    step.inNestedGroup = true;
    fields.push(...(await processFields(group.fields ?? [], step)));
  }
  return { group: { label: group.label, fields } };
}

/**
 * True if a hidden field still has to be processed: its value must decode, and
 * it may describe a delegatecall.
 */
function mustProcess(field: DescriptorFieldFormat): boolean {
  return (
    field.switch !== undefined ||
    field.interaction !== undefined ||
    decodes(field.format) ||
    (field.format === "calldata" && field.params?.operation !== undefined)
  );
}

/**
 * The separator of an array element, e.g. "Recipient {index}" → "Recipient 0".
 * Wallets display it before the field.
 */
function separatorOf(
  field: DescriptorFieldFormat,
  step?: number,
): string | undefined {
  const index = field.path?.match(/\.\[(\d+)\]/)?.[1] ?? step?.toString();
  return index && field.separator?.replace("{index}", index);
}

/** Puts the separator of a field that has several rows on the first one. */
function separate(
  items: Item[],
  field: DescriptorFieldFormat,
  ctx: FieldContext,
): Item[] {
  // An interaction needs no path, so its index can only come from the bundle.
  const separator = separatorOf(field, ctx.scope.iteration?.index);
  if (!separator || items.length === 0) return items;
  return [{ ...items[0], separator }, ...items.slice(1)];
}

/** Drop a group whose rows are all hidden, unless it carries a warning. */
function nonEmpty(group: DisplayFieldGroup): Item[] {
  return group.fields.length > 0 || group.warning ? [group] : [];
}

/**
 * Process a top-level field with a .[] array path.
 * Iterates over all array elements, expanding both the path and any .[] param values.
 */
async function processArrayField(
  fieldSpec: DescriptorFieldFormat,
  ctx: FieldContext,
): Promise<{ group: DisplayFieldGroup } | { warnings: Warning[] }> {
  const basePath = parseGroupBasePath(fieldSpec.path);
  const length = ctx.getArrayLength(basePath);
  const fieldArrayPaths = [{ path: fieldSpec.path, length }];

  const paramMismatch = checkParamArrayLengths(
    [fieldSpec],
    fieldArrayPaths,
    ctx,
  );
  if (paramMismatch) return { warnings: [paramMismatch] };

  if (length === 0) {
    return {
      group: emptyArrayGroup(
        fieldSpec.label,
        `Array at '${basePath}' is empty`,
      ),
    };
  }

  const iterResult = await iterateArrayField(fieldSpec, length, ctx);
  if ("warnings" in iterResult) return iterResult;

  joinArrayValues(fieldArrayPaths, ctx.renderedValues);
  return {
    group: { label: undefined, fields: iterResult.fields },
  };
}

/**
 * Process a single (non-group) field spec.
 * Returns no items if the field is hidden.
 */
export async function processSingleField(
  fieldSpec: DescriptorFieldFormat,
  ctx: FieldContext,
): Promise<{ items: Item[] } | { warnings: Warning[] }> {
  const definitionResult = mergeDefinitions(fieldSpec, ctx.definitions);
  const defWarnings = definitionResult.warnings;
  let merged = definitionResult.merged;
  if (defWarnings.length > 0) {
    return {
      warnings: defWarnings.map((msg) =>
        warn("DEFINITIONS_RESOLUTION_ERROR", msg),
      ),
    };
  }

  if (merged.interaction) {
    if (typeof merged.visible === "object") {
      invalidDescriptor(
        "A field with interaction cannot use a visibility rule",
      );
    }
    const items = await renderInteraction(merged, ctx);
    if (merged.visible === "never")
      return { items: shownItems(items, true, ctx) };
    return { items: separate(shownItems(items, false, ctx), merged, ctx) };
  }
  if (merged.switch || decodes(merged.format)) {
    // The rule compares the value before it is decoded.
    let hide = merged.visible === "never";
    if (typeof merged.visible === "object") {
      const value = resolveFieldValue(merged, ctx.resolvePath);
      if (!value) invalidForInput(`Path '${merged.path}' does not exist`);
      const visibility = evaluateVisibility(
        merged.visible,
        value.type === "bytes-slice"
          ? { type: "bytes", bytes: value.bytes }
          : value,
        merged.label ?? merged.path ?? "",
      );
      if ("warning" in visibility) return { warnings: [visibility.warning] };
      hide = visibility.hide;
    }
    const items = merged.switch
      ? await renderSwitch(merged, ctx)
      : merged.format === "abi"
        ? await renderAbi(merged, ctx)
        : await renderCustomEncoding(merged, ctx, hide);
    const shown = shownItems(items, hide, ctx);
    return { items: hide ? shown : separate(shown, merged, ctx) };
  }

  if (merged.visible === "never" && !mustProcess(merged)) return { items: [] };

  if (ctx.engine && !ctx.synthetic && merged.path) {
    const key = storeKey(merged.path, ctx.scope, ctx.engine.store);
    if (key !== undefined && ctx.engine.inlineKeys.has(key)) {
      invalidDescriptor(
        `'${merged.path}' is displayed by its entry and by a field`,
      );
    }
  }

  // Substitute metadata.maps references in the params before anything is
  // rendered, so format handlers only ever see constants.
  const mapResult = resolveParamMapReferences(
    merged,
    ctx.resolvePath,
    ctx.metadata,
  );
  if ("warning" in mapResult) return { warnings: [mapResult.warning] };
  merged = { ...merged, params: mapResult.params };

  const resolvedValue = resolveFieldValue(merged, ctx.resolvePath);
  if (!resolvedValue) {
    if (merged.path?.startsWith("@.")) {
      return {
        warnings: [
          warn(
            "CONTAINER_MISSING_REQUIRED_PATH",
            `Descriptor requires container field '${merged.path}', but it was not provided in the container`,
          ),
        ],
      };
    }
    return {
      warnings: [
        warn(
          "INVALID_DESCRIPTOR",
          `No value found for field '${merged.path ?? merged.value}'`,
        ),
      ],
    };
  }

  if (!merged.label && merged.visible !== "never") {
    return {
      warnings: [
        warn("INVALID_DESCRIPTOR", `Missing label for field '${merged.path}'`),
      ],
    };
  }
  // A field without a format is shown as raw.
  const format = merged.format ?? "raw";

  // Convert bytes-slice to a typed ArgumentValue based on the field format,
  // and coerce uint/int → address when the format expects an address (some
  // descriptors store addresses in uint256 slots, e.g. 1inch's `Address` type).
  const slice =
    resolvedValue.type === "bytes-slice" ||
    (ctx.coerce && resolvedValue.type === "bytes")
      ? { type: "bytes-slice" as const, bytes: resolvedValue.bytes }
      : undefined;
  let argValue: ArgumentValue = coerceResolvedValue(
    slice ?? resolvedValue,
    format,
  );

  // Encrypted fields are decrypted before anything reads the value, so that
  // visibility rules and the format handler both see the plaintext.
  let decryptionWarning: Warning | undefined;
  let rawEncryptedValue: string | undefined;
  if (merged.encryption) {
    rawEncryptedValue = bytesToHex(argumentValueToBytes(argValue));
    const decrypted = await decryptFieldValue(argValue, merged.encryption, ctx);
    if ("value" in decrypted) {
      argValue = decrypted.value;
    } else if (decrypted.warning.code === "DECRYPTION_FAILED") {
      // Recoverable: the value is real but cannot be shown, so the field still
      // renders as its fallbackLabel rather than being dropped — the user sees
      // that a value is present but withheld.
      decryptionWarning = decrypted.warning;
    } else {
      // A malformed `encryption` annotation is a descriptor bug, not a
      // decryption outcome. Fatal, like the other INVALID_DESCRIPTOR checks.
      return { warnings: [decrypted.warning] };
    }
  }

  const visibility = evaluateVisibility(
    merged.visible,
    argValue,
    merged.label ?? merged.path ?? "",
  );
  if ("warning" in visibility) return { warnings: [visibility.warning] };
  const hide = visibility.hide || merged.visible === "never";
  if (hide && !mustProcess(merged)) return { items: [] };

  let renderResult: RenderFieldResult;
  if (decryptionWarning) {
    // Without a plaintext there is nothing for the format handler to render, so
    // stand in the descriptor's fallbackLabel (or a generic placeholder) and
    // skip it — the ciphertext is never shown as the value, only on
    // rawEncryptedValue.
    renderResult = {
      rendered:
        merged.encryption?.fallbackLabel ?? DEFAULT_ENCRYPTED_PLACEHOLDER,
      warning: decryptionWarning,
    };
  } else {
    renderResult = await renderField(
      argValue,
      format,
      merged,
      ctx.resolvePath,
      ctx.chainId,
      ctx.metadata,
      ctx.externalDataProvider,
      ctx.formatEmbeddedCalldata,
      {
        ...(slice && !merged.encryption && { slice: slice.bytes }),
        callerIsNotSender: ctx.engine?.callerIsNotSender,
      },
    );
  }

  // A delegatecall is reported even if the rest of the call is not known.
  const { operation } = merged.params ?? {};
  if (
    format === "calldata" &&
    operation !== undefined &&
    !renderResult.embeddedCalldata &&
    resolveOperation(operation, ctx.resolvePath) === "DELEGATECALL"
  ) {
    renderResult.embeddedCalldata = { display: {}, operation: "DELEGATECALL" };
  }

  const {
    rendered,
    embeddedCalldata,
    warning: fieldWarning,
    tokenAddress,
    rawAddress,
  } = renderResult;

  // Kept out of value and renderedValues.
  const separator = separatorOf(merged);

  const displayField: DisplayField = {
    label: merged.label ?? "Hidden call",
    value: rendered,
    ...(separator && { separator }),
    fieldType: argValue.type,
    format,
    warning: fieldWarning,
    ...(rawAddress && { rawAddress }),
    ...(tokenAddress && { tokenAddress }),
    ...(embeddedCalldata && { embeddedCalldata }),
    ...(rawEncryptedValue && { rawEncryptedValue }),
  };

  if (hide) return { items: shownItems([displayField], true, ctx) };
  if (merged.path) {
    ctx.renderedValues.set(stripStructuredRootPrefix(merged.path), rendered);
  }
  return { items: [displayField] };
}

/** The rows to display: of a hidden field, only its delegatecalls. */
function shownItems(items: Item[], hide: boolean, ctx: FieldContext): Item[] {
  return hide ? hiddenDelegatecalls(items, ctx.resolvePath) : items;
}

/** A path of a group's child. Only a path without a root is relative. */
function pathInGroup(prefix: string, path: string): string {
  return /^[#$@~](\.|$)/.test(path) ? path : `${prefix}.${path}`;
}

/**
 * Pattern 1: Group iterates over a single array, children are relative paths.
 * E.g. PermitBatch: path="details.[]", children: amount, expiration, nonce.
 */
async function processGroupArrayPath(
  group: DescriptorFieldGroup,
  ctx: FieldContext,
): Promise<{ group: DisplayFieldGroup } | { warnings: Warning[] }> {
  const basePath = parseGroupBasePath(group.path);
  const length = ctx.getArrayLength(basePath);

  if (length === 0) {
    return {
      group: emptyArrayGroup(group.label, `Array at '${basePath}' is empty`),
    };
  }

  const allFields: Item[] = [];
  for (let i = 0; i < length; i++) {
    const indexed = childContext(ctx, {
      ...ctx.scope,
      iteration: { index: i, length },
    });
    const prefix = `${basePath}.[${i}]`;
    const scopedResolve: ResolvePath = (path: string) =>
      indexed.resolvePath(pathInGroup(prefix, path));

    const result = await processFlatFields(group.fields ?? [], {
      ...indexed,
      resolvePath: scopedResolve,
    });
    if ("warnings" in result) return result;

    allFields.push(...result.fields);
  }

  return { group: { label: group.label, fields: allFields } };
}

/**
 * Pattern 2: Children have their own .[] paths.
 * - Sequential (default): each child array is iterated fully before the next.
 * - Bundled: children are paired by index across parallel arrays.
 */
async function processChildArrayPaths(
  group: DescriptorFieldGroup,
  ctx: FieldContext,
): Promise<{ group: DisplayFieldGroup } | { warnings: Warning[] }> {
  const childFields = group.fields ?? [];
  const arrayPaths: { path: string; length: number }[] = [];
  for (const child of childFields) {
    if (!isFieldGroup(child) && child.path?.includes(".[]")) {
      const childBasePath = parseGroupBasePath(child.path);
      arrayPaths.push({
        path: child.path,
        length: ctx.getArrayLength(childBasePath),
      });
    }
  }

  const isBundled = group.iteration === "bundled";
  const first = arrayPaths[0]?.length ?? 0;

  if (isBundled) {
    const lengths = arrayPaths.map((a) => a.length);
    if (lengths.some((l) => l !== first)) {
      const detail = arrayPaths
        .map((a) => `${parseGroupBasePath(a.path)}=${a.length}`)
        .join(", ");
      return {
        warnings: [
          warn(
            "BUNDLED_ARRAY_SIZE_MISMATCH",
            `Bundled arrays must have equal lengths: ${detail}`,
          ),
        ],
      };
    }
  }

  // Per ERC-7730: when a field param references an array path, it must have
  // the same length as the field's own array path.
  const paramMismatch = checkParamArrayLengths(childFields, arrayPaths, ctx);
  if (paramMismatch) return { warnings: [paramMismatch] };

  if (arrayPaths.every((a) => a.length === 0)) {
    return {
      group: emptyArrayGroup(group.label, "All arrays in group are empty"),
    };
  }

  if (isBundled) {
    // Bundled: pair children by index — a0[0] a1[0] a0[1] a1[1] ...
    const allFields: Item[] = [];
    for (let i = 0; i < first; i++) {
      const step = childContext(ctx, {
        ...ctx.scope,
        iteration: { index: i, length: first },
      });
      const result = await processFlatFields(
        expandArrayIndex(childFields, i),
        step,
      );
      if ("warnings" in result) return result;
      allFields.push(...result.fields);
    }

    joinArrayValues(arrayPaths, ctx.renderedValues);
    return { group: { label: group.label, fields: allFields } };
  }

  // Sequential (default): iterate each child array fully — a0[0] a0[1] ... a1[0] a1[1] ...
  const allFields: Item[] = [];
  for (const child of childFields) {
    if (isFieldGroup(child)) {
      return {
        warnings: [
          warn(
            "UNSUPPORTED_NESTED_FIELD_GROUP",
            "Nested field groups are not supported",
          ),
        ],
      };
    }

    if (child.path?.includes(".[]")) {
      const childBasePath = parseGroupBasePath(child.path);
      const len = ctx.getArrayLength(childBasePath);
      const iterResult = await iterateArrayField(child, len, ctx);
      if ("warnings" in iterResult) return iterResult;
      allFields.push(...iterResult.fields);
    } else {
      const result = await processSingleField(child, ctx);
      if ("warnings" in result) return result;
      allFields.push(...result.items);
    }
  }

  joinArrayValues(arrayPaths, ctx.renderedValues);
  return { group: { label: group.label, fields: allFields } };
}

/**
 * Pattern 3: Group path points to a static tuple (no .[] anywhere).
 * Children are resolved relative to the tuple path — e.g. group
 * `path: "#.swapData"` with child `path: "fromAmount"` resolves to
 * `swapData.fromAmount`. Always returns a DisplayFieldGroup (label may be
 * undefined); the rendering UI decides how to display unlabeled groups.
 */
async function processStructGroup(
  group: DescriptorFieldGroup,
  ctx: FieldContext,
): Promise<{ group: DisplayFieldGroup } | { warnings: Warning[] }> {
  const prefix = parseGroupBasePath(group.path);

  const scopedCtx: FieldContext = prefix
    ? {
        ...ctx,
        resolvePath: (path: string) =>
          ctx.resolvePath(pathInGroup(prefix, path)),
      }
    : ctx;

  const result = await processFlatFields(group.fields ?? [], scopedCtx);
  if ("warnings" in result) return result;

  return { group: { label: group.label, fields: result.fields } };
}

/** True iff any direct child of the group has an `.[]` array iterator in its path. */
function groupHasArrayChildren(group: DescriptorFieldGroup): boolean {
  for (const child of group.fields ?? []) {
    if (!isFieldGroup(child) && child.path?.includes(".[]")) return true;
  }
  return false;
}

/**
 * Process a flat list of field specs (no groups allowed).
 * Used inside field groups where nesting is not supported.
 */
async function processFlatFields(
  fieldSpecs: (DescriptorFieldFormat | DescriptorFieldGroup)[],
  ctx: FieldContext,
): Promise<{ fields: Item[] } | { warnings: Warning[] }> {
  ctx = predecode(fieldSpecs, ctx);
  const fields: Item[] = [];

  for (const fieldSpec of fieldSpecs) {
    if (isFieldGroup(fieldSpec)) {
      return {
        warnings: [
          warn(
            "UNSUPPORTED_NESTED_FIELD_GROUP",
            "Nested field groups are not supported",
          ),
        ],
      };
    }
    const result = await processSingleField(fieldSpec, ctx);
    if ("warnings" in result) return result;
    fields.push(...result.items);
  }

  return { fields };
}

/**
 * Create an empty DisplayFieldGroup with an EMPTY_ARRAY warning.
 */
function emptyArrayGroup(
  label: string | undefined,
  message: string,
): DisplayFieldGroup {
  return { label, fields: [], warning: warn("EMPTY_ARRAY", message) };
}

/** Apply `map` to every path in the params. */
function mapParamPaths(
  params: DescriptorFieldFormatParams,
  map: (path: string) => string,
): DescriptorFieldFormatParams {
  const result: Record<string, unknown> = { ...params };
  for (const [key, value] of Object.entries(params)) {
    if (typeof value === "string") result[key] = map(value);
    else if (isMapReference(value)) {
      result[key] = { ...value, keyPath: map(value.keyPath) };
    } else if (key === "operation") {
      const operation = value as Exclude<DescriptorOperation, string>;
      result[key] = { ...operation, expression: map(operation.expression) };
    }
  }
  return result as DescriptorFieldFormatParams;
}

/** The same for a `switch`, without the fields of its cases. */
function mapSwitchPaths(
  spec: DescriptorSwitch,
  map: (path: string) => string,
): DescriptorSwitch {
  let { expression } = spec;
  if (typeof expression === "string") expression = map(expression);
  else if ("path" in expression) {
    expression = { ...expression, path: map(expression.path) };
  }
  const cases = Object.entries(spec.cases ?? {}).map(([key, value]) => {
    if (typeof value === "string") return [key, value];
    const { switch: inner, format } = value;
    const params = value.params as DescriptorFieldFormatParams | undefined;
    return [
      key,
      {
        ...value,
        ...(inner !== undefined && {
          switch: mapSwitchPaths(inner as DescriptorSwitch, map),
        }),
        ...(params !== undefined &&
          !decodes(format) && {
            params: mapParamPaths(params, map),
          }),
      },
    ];
  });
  return { expression, cases: Object.fromEntries(cases) };
}

/**
 * Apply `map` to the paths that a field uses next to its own `path`: in
 * `params`, `switch` and `interaction`.
 */
function mapFieldPaths(
  field: DescriptorFieldFormat,
  map: (path: string) => string,
): DescriptorFieldFormat {
  const result = { ...field };
  if (field.params && !decodes(field.format)) {
    result.params = mapParamPaths(field.params, map);
  }
  if (field.switch) result.switch = mapSwitchPaths(field.switch, map);
  if (field.interaction) {
    const { args, ...rest } = field.interaction;
    result.interaction = {
      ...mapParamPaths(rest as DescriptorFieldFormatParams, map),
      args: args?.map((arg) =>
        arg.path !== undefined
          ? { ...arg, path: map(arg.path) }
          : isMapReference(arg.value)
            ? {
                value: { ...arg.value, keyPath: map(arg.value.keyPath) },
              }
            : arg,
      ),
    };
  }
  return result;
}

/** The `.[]` paths that a field uses next to its own `path`. */
function parallelArrays(field: DescriptorFieldFormat): string[] {
  const paths: string[] = [];
  mapFieldPaths(field, (path) => {
    if (path.includes(".[]")) paths.push(path);
    return path;
  });
  return paths;
}

/**
 * Expand a single field spec for a given array index: replaces .[] with
 * .[index] in its path and in the paths that refer to parallel arrays.
 */
function expandFieldForIndex(
  field: DescriptorFieldFormat,
  index: number,
): DescriptorFieldFormat {
  const expand = (path: string) => path.replace(".[]", `.[${index}]`);
  return {
    ...mapFieldPaths(field, expand),
    path: field.path && expand(field.path),
  };
}

/**
 * Replace .[] with .[index] in child field paths and param values
 * for a given iteration index.
 */
function expandArrayIndex(
  childFields: (DescriptorFieldFormat | DescriptorFieldGroup)[],
  index: number,
): (DescriptorFieldFormat | DescriptorFieldGroup)[] {
  return childFields.map((child) => {
    if (isFieldGroup(child)) return child;
    if (child.path?.includes(".[]")) return expandFieldForIndex(child, index);
    return child;
  });
}

/**
 * Iterate over array elements, expanding the field spec for each index
 * and processing it. Shared by processIteratedField and sequential
 * processChildArrayPaths.
 */
async function iterateArrayField(
  field: DescriptorFieldFormat,
  length: number,
  ctx: FieldContext,
): Promise<{ fields: Item[] } | { warnings: Warning[] }> {
  const fields: Item[] = [];
  for (let i = 0; i < length; i++) {
    const indexed = expandFieldForIndex(field, i);
    const step = childContext(ctx, {
      ...ctx.scope,
      iteration: { index: i, length },
    });
    if (indexed.path?.includes(".[]")) {
      const nested = await processArrayField(indexed, step);
      if ("warnings" in nested) return nested;
      fields.push(...nonEmpty(nested.group));
      continue;
    }
    const result = await processSingleField(indexed, step);
    if ("warnings" in result) return result;
    fields.push(...result.items);
  }
  return { fields };
}

/**
 * For each array wildcard path, join the rendered values of
 * individual elements (e.g. "recipients.[0]", "recipients.[1]" or
 * "items.[0].amount", "items.[1].amount") with " and " and store the result
 * under the array wildcard path (e.g. "recipients.[]" or "items.[].amount") in
 * renderedValues. For top-level array fields, also store the result under the
 * base path (e.g. "recipients") for descriptor compatibility.
 */
function joinArrayValues(
  arrayPaths: { path: string | undefined; length: number }[],
  renderedValues: Map<string, string>,
): void {
  for (const { path, length } of arrayPaths) {
    if (!path) continue;
    const wildcardPath = stripStructuredRootPrefix(path);
    const parts: string[] = [];
    for (let i = 0; i < length; i++) {
      const v = renderedValues.get(wildcardPath.replace(".[]", `.[${i}]`));
      if (v !== undefined) parts.push(v);
    }
    if (parts.length > 0) {
      const joined = parts.join(" and ");
      renderedValues.set(wildcardPath, joined);
      if (wildcardPath.endsWith(".[]")) {
        renderedValues.set(wildcardPath.slice(0, -3), joined);
      }
    }
  }
}

/**
 * Check that parameter array paths referenced by child fields have the same
 * length as the field's own array path. Per ERC-7730, parameter arrays must
 * match the formatted array length.
 */
function checkParamArrayLengths(
  childFields: (DescriptorFieldFormat | DescriptorFieldGroup)[],
  fieldArrayPaths: { path: string | undefined; length: number }[],
  ctx: FieldContext,
): Warning | undefined {
  for (const child of childFields) {
    if (isFieldGroup(child) || !child.path?.includes(".[]")) continue;
    const childBasePath = parseGroupBasePath(child.path);
    const fieldLength = fieldArrayPaths.find(
      (a) => parseGroupBasePath(a.path) === childBasePath,
    )?.length;
    if (fieldLength === undefined) continue;

    for (const path of parallelArrays(child)) {
      const paramBasePath = parseGroupBasePath(path);
      const paramLength = ctx.getArrayLength(paramBasePath);
      if (paramLength !== fieldLength) {
        return warn(
          "PARAM_ARRAY_SIZE_MISMATCH",
          `Parameter array '${paramBasePath}' has length ${paramLength} but field array '${childBasePath}' has length ${fieldLength}`,
        );
      }
    }
  }
  return undefined;
}

/**
 * Parse the base array path from a `.[]` selector — the prefix up to (but
 * excluding) the first `.[]`. Returns the path unchanged if there is no
 * `.[]` selector.
 *
 * Examples:
 *   "details.[]"            → "details"
 *   "creators.[].account"   → "creators"
 *   "tokenId"               → "tokenId"
 */
function parseGroupBasePath(path: string | undefined): string {
  if (!path) return "";
  const idx = path.indexOf(".[]");
  if (idx === -1) return path;
  return path.slice(0, idx);
}

// ---------------------------------------------------------------------------
// Map Support
// ---------------------------------------------------------------------------

/** Type guard for a `{ map, keyPath }` map reference param. */
function isMapReference(value: unknown): value is DescriptorMapReference {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as DescriptorMapReference).map === "string" &&
    typeof (value as DescriptorMapReference).keyPath === "string"
  );
}

/**
 * Resolve a `{ map, keyPath }` reference against `metadata.maps`.
 *
 * Per ERC-7730 a lookup miss makes the descriptor invalid for this
 * transaction, so it is reported as INVALID_DESCRIPTOR. A key path that
 * names a missing container field is reported like any other missing
 * container path. `where` names the param and field for the messages.
 */
function resolveMapReference(
  ref: DescriptorMapReference,
  resolvePath: ResolvePath,
  metadata: DescriptorMetadata | undefined,
  where: string,
): { value: string | number | boolean } | { warning: Warning } {
  const resolved = resolvePath(ref.keyPath);
  if (!resolved) {
    if (ref.keyPath.startsWith("@.")) {
      return {
        warning: warn(
          "CONTAINER_MISSING_REQUIRED_PATH",
          `Descriptor requires container field '${ref.keyPath}' for ${where}, but it was not provided in the container`,
        ),
      };
    }
    return {
      warning: warn(
        "INVALID_DESCRIPTOR",
        `No value found for key path '${ref.keyPath}' of ${where}`,
      ),
    };
  }

  const key = ref.mask === undefined ? resolved : applyMask(resolved, ref.mask);
  const entries = resolveMetadataValue(metadata, `${ref.map}.values`);
  const value =
    entries && typeof entries === "object"
      ? selectEntry(entries as Record<string, unknown>, key)
      : undefined;
  if (
    typeof value !== "string" &&
    typeof value !== "number" &&
    typeof value !== "boolean"
  ) {
    return {
      warning: warn(
        "INVALID_DESCRIPTOR",
        `No entry for key '${"bytes" in key ? bytesToHex(key.bytes) : key.value}' in map '${ref.map}' (${where})`,
      ),
    };
  }
  return { value };
}

/**
 * Substitute every map reference in the field's params with its resolved
 * constant. Values keep their JSON type, so a map can feed a numeric param.
 */
export function resolveParamMapReferences(
  field: Pick<DescriptorFieldFormat, "params" | "label" | "path">,
  resolvePath: ResolvePath,
  metadata: DescriptorMetadata | undefined,
): { params: DescriptorFieldFormatParams | undefined } | { warning: Warning } {
  if (!field.params) return { params: undefined };

  let substituted: Record<string, unknown> | undefined;
  for (const [name, value] of Object.entries(field.params)) {
    if (!isMapReference(value)) continue;
    const result = resolveMapReference(
      value,
      resolvePath,
      metadata,
      `param '${name}' of field '${field.label ?? field.path}'`,
    );
    if ("warning" in result) return result;
    substituted ??= { ...field.params };
    substituted[name] = result.value;
  }

  return {
    params: substituted ?? field.params,
  };
}

// ---------------------------------------------------------------------------
// Byte Slice Support
// ---------------------------------------------------------------------------

/** Parsed byte range from a path like "foo.[-20:]" or "bar.[0:20]". */
export interface ByteSlice {
  start?: number;
  end?: number;
}

/**
 * Parse a byte range slice from the end of a path.
 * Byte ranges contain a colon: .[start:end], .[-20:], .[:1], .[292:324].
 * Single array indices like .[0] or .[-1] are NOT byte slices (no colon).
 * Returns null if no byte slice is found.
 */
export function parseByteSlice(
  path: string,
): { basePath: string; slice: ByteSlice } | null {
  const match = path.match(/^(.+)\.\[(-?\d*):(-?\d*)\]$/);
  if (!match) return null;
  return {
    basePath: match[1],
    slice: {
      start: match[2].length > 0 ? parseInt(match[2], 10) : undefined,
      end: match[3].length > 0 ? parseInt(match[3], 10) : undefined,
    },
  };
}

/**
 * Apply a byte slice and return the raw sliced bytes.
 */
export function applyByteSlice(
  rawBytes: Uint8Array,
  slice: ByteSlice,
): Uint8Array {
  const len = rawBytes.length;
  let start = slice.start ?? 0;
  let end = slice.end ?? len;
  if (start < 0) start = Math.max(0, len + start);
  if (end < 0) end = Math.max(0, len + end);
  start = Math.min(start, len);
  end = Math.min(end, len);
  if (start >= end) return new Uint8Array(0);
  return rawBytes.slice(start, end);
}

/**
 * Build a slice-aware ResolvePath from a BaseResolvePath.
 * Paths with byte slice notation (e.g. "srcToken.[-20:]") are resolved by
 * fetching the base value and returning a BytesSliceValue with the raw bytes.
 */
export function buildSliceResolvePath(resolve: BaseResolvePath): ResolvePath {
  return (path: string) => {
    const parsed = parseByteSlice(path);
    if (!parsed) return resolve(path);
    const baseValue = resolve(parsed.basePath);
    if (!baseValue) return undefined;
    const rawBytes = argumentValueToBytes(baseValue);
    const sliced = applyByteSlice(rawBytes, parsed.slice);
    const { start = 0, end = rawBytes.length } = parsed.slice;
    const short = [start, end].some(
      (at) => at > rawBytes.length || at < -rawBytes.length,
    );
    return { type: "bytes-slice", bytes: sliced, ...(short && { short }) };
  };
}

/**
 * Convert raw slice bytes to an ArgumentValue for a given FieldType.
 *
 * `bits` sets the width used to interpret a signed `int`, which decides where
 * the sign bit sits. Omit it when the bytes are inherently the value's full
 * width — a byte slice or an ABI word — so the width follows their length.
 * Pass it when the caller chose the length independently of the declared type,
 * as a wallet does when returning a decrypted plaintext: without it, a positive
 * value whose minimal encoding has the top bit set (`200` → `0xc8`) would be
 * read as negative.
 */
export function bytesSliceToFieldType(
  bytes: Uint8Array,
  fieldType: FieldType,
  bits?: number,
): ArgumentValue {
  switch (fieldType) {
    case "address":
      // Try to parse as address, but fall back to bytes if it doesn't fit
      return bytesToAddressArgumentValue(bytes) ?? { type: "bytes", bytes };
    case "uint":
      return { type: "uint", value: bytesToUnsignedBigInt(bytes) };
    case "int":
      return { type: "int", value: bytesToSignedBigInt(bytes, bits) };
    case "bool":
      return {
        type: "bool",
        value: bytes.length > 0 && bytes[bytes.length - 1] !== 0,
      };
    case "string":
      return { type: "string", value: bytesToAscii(bytes) };
    case "bytes":
    default:
      return { type: "bytes", bytes };
  }
}

/**
 * Convert a BytesSliceValue to an ArgumentValue based on the field format's
 * expected type. Uses the ERC-7730 format→type mapping to determine how to
 * interpret the raw slice bytes.
 */
export function bytesSliceToArgumentValue(
  slice: BytesSliceValue,
  format: DescriptorFieldFormatType,
): ArgumentValue {
  const fieldType = fieldTypeForFormat(format);
  return bytesSliceToFieldType(slice.bytes, fieldType);
}

/**
 * Coerce a resolved value to the ArgumentValue expected by the field format:
 *   - bytes-slice → re-interpreted as the format's expected primary type
 *   - uint/int    → coerced to address when the format expects an address
 *                   (low 20 bytes of the 32-byte big-endian encoding); this
 *                   supports descriptors that store addresses in uint256 slots
 *
 * Falls through to the input value unchanged otherwise.
 */
function coerceResolvedValue(
  value: ArgumentValue | BytesSliceValue,
  format: DescriptorFieldFormatType,
): ArgumentValue {
  if (value.type === "bytes-slice") {
    return bytesSliceToArgumentValue(value, format);
  }
  if (
    (value.type === "uint" || value.type === "int") &&
    fieldTypeForFormat(format) === "address"
  ) {
    return resolvedToAddress(value) ?? value;
  }
  return value;
}

// ---------------------------------------------------------------------------
// Encryption (ERC-7730 `encryption` field)
// ---------------------------------------------------------------------------

/** A descriptor's declared `plaintextType`, parsed. */
export type PlaintextType = {
  /** How the decrypted bytes are interpreted. */
  fieldType: FieldType;
  /**
   * Widest plaintext the type can hold, in bytes. Undefined for the unbounded
   * types (`bytes`, `string`).
   */
  maxBytes?: number;
};

/**
 * Parse a descriptor's declared `plaintextType` (a canonical Solidity type,
 * e.g. "uint64") into the FieldType used to interpret the decrypted bytes and
 * the width that plaintext may occupy.
 *
 * Returns undefined for types that are not valid Solidity value types, so the
 * caller can surface a descriptor error rather than silently guessing.
 */
export function parsePlaintextType(
  plaintextType: string,
): PlaintextType | undefined {
  switch (plaintextType) {
    case "bool":
      return { fieldType: "bool", maxBytes: 1 };
    case "address":
      return { fieldType: "address", maxBytes: 20 };
    case "string":
    case "bytes":
      return { fieldType: plaintextType };
  }

  // uintN / intN — N must be a multiple of 8 in 8..256. The bare `uint`/`int`
  // aliases are rejected: the spec requires canonical Solidity types.
  const int = /^(u?)int(\d+)$/.exec(plaintextType);
  if (int) {
    const bits = Number(int[2]);
    if (bits < 8 || bits > 256 || bits % 8 !== 0) return undefined;
    return { fieldType: int[1] ? "uint" : "int", maxBytes: bits / 8 };
  }

  // bytesN — N in 1..32.
  const bytes = /^bytes(\d+)$/.exec(plaintextType);
  if (bytes) {
    const size = Number(bytes[1]);
    if (size < 1 || size > 32) return undefined;
    return { fieldType: "bytes", maxBytes: size };
  }

  return undefined;
}

/**
 * Whether decrypted bytes are too wide for the declared plaintext type.
 *
 * Integers, addresses and bools are big-endian quantities, so leading zeros
 * carry no value — a wallet returning a zero-padded 32-byte ABI word is
 * accepted as long as the value itself fits. For `bytesN` every byte is part of
 * the value, so the raw length is what must fit.
 *
 * Only `0x00` is stripped, so a sign-extended negative (`-1` as `0xff…ff`) is
 * rejected where its zero-padded positive counterpart would pass. That is
 * intentional: a signed value is returned at exactly its declared width, so
 * padding it out to a wider word is already outside the contract, and
 * rejecting shows the fallback rather than a wrong number.
 */
function exceedsPlaintextWidth(
  bytes: Uint8Array,
  type: PlaintextType,
): boolean {
  if (type.maxBytes === undefined) return false;
  const significant =
    type.fieldType === "bytes" ? bytes : stripLeadingZeros(bytes);
  return significant.length > type.maxBytes;
}

/**
 * Decrypt a field value via the wallet's resolveDecryptedValue callback and
 * re-interpret the returned bytes as the descriptor's declared plaintextType.
 *
 * The declared type — not the shape of the returned value — drives the
 * conversion: the descriptor states the intent, and inferring instead would
 * misread a `bytes20` plaintext as an address. This mirrors how byte slices
 * are coerced by their expected type rather than by inspection.
 *
 * Warnings come in two kinds, which the caller handles differently:
 * `DECRYPTION_FAILED` means the value is real but unavailable, so the field
 * falls back to its `fallbackLabel`; `INVALID_DESCRIPTOR` means the `encryption`
 * annotation itself is malformed, which is fatal for the whole format.
 */
async function decryptFieldValue(
  encrypted: ArgumentValue,
  encryption: DescriptorFieldEncryption,
  ctx: FieldContext,
): Promise<{ value: ArgumentValue } | { warning: Warning }> {
  const { scheme, plaintextType } = encryption;
  if (!scheme || !plaintextType) {
    return {
      warning: warn(
        "INVALID_DESCRIPTOR",
        `Field encryption requires both 'scheme' and 'plaintextType'`,
      ),
    };
  }

  const parsedType = parsePlaintextType(plaintextType);
  if (!parsedType) {
    return {
      warning: warn(
        "INVALID_DESCRIPTOR",
        `Unsupported encryption plaintextType '${plaintextType}'`,
      ),
    };
  }

  if (ctx.chainId === undefined) {
    return {
      warning: warn(
        "DECRYPTION_FAILED",
        "Cannot decrypt a field without a chainId on the container",
      ),
    };
  }

  const provider = ctx.externalDataProvider;
  if (!provider?.resolveDecryptedValue) {
    return {
      warning: warn(
        "DECRYPTION_FAILED",
        `No resolveDecryptedValue provider to decrypt '${scheme}' value`,
      ),
    };
  }

  // The contract the ciphertext is accessed through. Absent for EIP-712 typed
  // data whose domain declares no verifyingContract.
  const to = ctx.resolvePath("@.to");
  const contractAddress =
    to && to.type === "address" ? toChecksumAddress(to.bytes) : undefined;

  const encryptedHex = bytesToHex(argumentValueToBytes(encrypted));
  let result: DecryptedValueResult | null;
  try {
    result =
      (await provider.resolveDecryptedValue(ctx.chainId, encryptedHex, {
        scheme,
        contractAddress,
      })) ?? null;
  } catch {
    result = null;
  }
  if (!result) {
    return {
      warning: warn("DECRYPTION_FAILED", `Could not decrypt '${scheme}' value`),
    };
  }

  let bytes: Uint8Array;
  try {
    bytes = hexToBytes(result.value);
  } catch {
    return {
      warning: warn(
        "DECRYPTION_FAILED",
        `Decrypted '${scheme}' value '${result.value}' is not valid hex`,
      ),
    };
  }

  // A plaintext too wide for its declared type cannot be rendered faithfully —
  // a 32-byte value read as a `uint64` amount would display a wildly wrong
  // number. Treat it as a failed decryption rather than showing it.
  if (exceedsPlaintextWidth(bytes, parsedType)) {
    return {
      warning: warn(
        "DECRYPTION_FAILED",
        `Decrypted '${scheme}' value is ${bytes.length} bytes, too wide for '${plaintextType}'`,
      ),
    };
  }

  // The declared type, not the returned length, fixes the width — the wallet
  // chose that length, and a minimally-encoded positive `intN` would otherwise
  // read as negative.
  return {
    value: bytesSliceToFieldType(
      bytes,
      parsedType.fieldType,
      parsedType.maxBytes === undefined ? undefined : parsedType.maxBytes * 8,
    ),
  };
}

/**
 * Placeholder for an undecryptable field whose descriptor declares no
 * `fallbackLabel`. Deliberately generic — an encrypted field is not necessarily
 * an amount. Reads naturally against the field's own label ("Amount: [Encrypted]").
 */
const DEFAULT_ENCRYPTED_PLACEHOLDER = "[Encrypted]";

// ---------------------------------------------------------------------------
// Visibility rules (ERC-7730 `visible` field)
// ---------------------------------------------------------------------------

type VisibilityResult = { hide: boolean } | { warning: Warning };

/**
 * Evaluate a field's `visible` rule against its resolved value.
 * The "never" case is handled earlier in processSingleField before value resolution.
 *
 *   - "always" / "optional" / undefined → shown
 *   - { ifNotIn: [...] }                 → hidden when the value matches any entry
 *   - { mustMatch: [...] }               → always hidden; emits a MUSTMATCH_VIOLATION
 *                                          warning when the value does NOT match
 */
function evaluateVisibility(
  visible: DescriptorFieldFormat["visible"],
  argValue: ArgumentValue,
  fieldLabel: string,
): VisibilityResult {
  if (typeof visible !== "object") {
    return { hide: false };
  }

  if ("ifNotIn" in visible && visible.ifNotIn) {
    return { hide: matchesAnyCandidate(argValue, visible.ifNotIn) };
  }

  if ("mustMatch" in visible && visible.mustMatch) {
    if (matchesAnyCandidate(argValue, visible.mustMatch)) {
      return { hide: true };
    }
    return {
      warning: warn(
        "MUSTMATCH_VIOLATION",
        `Field '${fieldLabel}' value does not match any of the required values`,
      ),
    };
  }

  return { hide: false };
}

function matchesAnyCandidate(
  argValue: ArgumentValue,
  candidates: Array<string | number | boolean | null>,
): boolean {
  return candidates.some((c) => {
    const candidateValue = toArgumentValue(c);
    if (candidateValue === undefined) return false;
    if (argumentValueEquals(argValue, candidateValue)) return true;
    // Cross-type: if the candidate is a JS number, compare its big-endian
    // byte encoding against the argument's bytes (leading zeros stripped on
    // both sides). This lets `visible: { ifNotIn: [0] }` hide unset `bytes`
    // fields (initCode, paymasterAndData, etc.) on ERC-4337
    // PackedUserOperation-style messages, and more generally match any
    // numeric candidate against the equivalent bytes encoding.
    if (typeof c === "number" && argValue.type === "bytes") {
      const candidateBytes = stripLeadingZeros(bigIntToBytes(BigInt(c)));
      const argBytes = stripLeadingZeros(argValue.bytes);
      return bytesEqual(candidateBytes, argBytes);
    }
    return false;
  });
}

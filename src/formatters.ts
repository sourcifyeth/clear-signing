/**
 * Shared field formatting logic used by both engine.ts (calldata) and eip712.ts (typed data).
 */

import type {
  ChainInfoResult,
  DescriptorFieldFormat,
  DescriptorFieldFormatType,
  DescriptorMetadata,
  EmbeddedCalldata,
  ExternalDataProvider,
  FormatCalldata,
  NftCollectionNameResult,
  TokenResult,
  Warning,
} from "./types.js";
import type { ArgumentValue, ResolvePath } from "./descriptor.js";
import { invalidDescriptor } from "./errors.js";
import { resolveOperation } from "./extended.js";
import { formatNestedCall } from "./nested.js";
import { applyMask, selectEntry } from "./switch.js";
import { resolveMetadataValue, resolvedToAddress } from "./descriptor.js";
import {
  bytesToUnsignedBigInt,
  bytesToHex,
  formatAmountWithDecimals,
  hexToBytes,
  isAddressString,
  parseAmount,
  parseBigInt,
  toChecksumAddress,
  warn,
} from "./utils.js";

export type FieldFormatOptions = Pick<
  DescriptorFieldFormat,
  "params" | "visible" | "separator" | "encryption"
>;

export type RenderFieldResult = {
  rendered: string;
  embeddedCalldata?: EmbeddedCalldata;
  warning?: Warning;
  tokenAddress?: string;
  rawAddress?: string;
};

/** What a format has to know about a value besides the value itself. */
export interface ValueSource {
  /** The bytes of a slice that was read as another type. */
  slice?: Uint8Array;
  /** `@.from` is not the account that sends the transaction. */
  callerIsNotSender?: boolean;
}

/**
 * Unified field renderer for both calldata and EIP-712 typed data.
 *
 * Dispatches on `field.format` and uses `resolvePath` to resolve secondary
 * paths (e.g. `tokenPath` for tokenAmount fields).
 */
export async function renderField(
  value: ArgumentValue,
  format: DescriptorFieldFormatType,
  fieldOptions: FieldFormatOptions,
  resolvePath: ResolvePath,
  chainId: number | undefined,
  metadata: DescriptorMetadata | undefined,
  externalDataProvider?: ExternalDataProvider,
  formatEmbeddedCalldata?: FormatCalldata,
  source: ValueSource = {},
): Promise<RenderFieldResult> {
  switch (format) {
    case "raw":
      return formatRaw(value);
    case "amount":
      return await formatNativeAmount(value, chainId, externalDataProvider);
    case "tokenAmount":
      return await formatTokenAmount(
        fieldOptions,
        value,
        resolvePath,
        chainId,
        metadata,
        externalDataProvider,
      );
    case "nftName":
      return await formatNftName(
        fieldOptions,
        value,
        resolvePath,
        chainId,
        externalDataProvider,
      );
    case "date":
      return await formatDate(
        value,
        fieldOptions,
        chainId,
        externalDataProvider,
      );
    case "duration":
      return formatDuration(value);
    case "unit":
      return formatUnit(value, fieldOptions, metadata);
    case "enum":
      return formatEnum(fieldOptions, value, metadata, source.slice);
    case "chainId":
      return await formatChainId(value, externalDataProvider);
    case "calldata":
      return await formatCalldata(
        value,
        fieldOptions,
        resolvePath,
        chainId,
        formatEmbeddedCalldata,
      );
    case "addressName":
      return await formatAddressName(
        value,
        fieldOptions,
        resolvePath,
        externalDataProvider,
        source.callerIsNotSender,
      );
    case "tokenTicker":
      return await formatTokenTicker(
        value,
        fieldOptions,
        resolvePath,
        chainId,
        externalDataProvider,
      );
    default:
      return formatRaw(value);
  }
}

// ---------------------------------------------------------------------------
// raw format
// ---------------------------------------------------------------------------

export function formatRaw(value: ArgumentValue): RenderFieldResult {
  const rendered = renderRaw(value);
  if (value.type === "address") {
    return { rendered, rawAddress: toChecksumAddress(value.bytes) };
  }
  return { rendered };
}

export function renderRaw(value: ArgumentValue): string {
  switch (value.type) {
    case "address":
      return toChecksumAddress(value.bytes);
    case "uint":
    case "int":
      return value.value.toString();
    case "bool":
      return value.value.toString();
    case "string":
      return value.value;
    case "bytes":
      return bytesToHex(value.bytes);
  }
}

// ---------------------------------------------------------------------------
// amount format
// ---------------------------------------------------------------------------

export async function formatNativeAmount(
  value: ArgumentValue,
  chainId: number | undefined,
  externalDataProvider?: ExternalDataProvider,
): Promise<RenderFieldResult> {
  if (value.type !== "uint" && value.type !== "int") {
    return typeMismatch(value, "uint or int", "amount");
  }

  let chainInfo: ChainInfoResult | null = null;
  if (chainId !== undefined) {
    try {
      chainInfo =
        (await externalDataProvider?.resolveChainInfo?.(chainId)) ?? null;
    } catch {
      /* fall through */
    }
  }
  if (!chainInfo) {
    return {
      rendered: renderRaw(value),
      warning: warn("UNKNOWN_CHAIN", "Chain info could not be resolved"),
    };
  }

  const native = chainInfo.nativeCurrency;
  const formatted = formatAmountWithDecimals(value.value, native.decimals);
  return { rendered: `${formatted} ${native.symbol}` };
}

// ---------------------------------------------------------------------------
// tokenAmount format
// ---------------------------------------------------------------------------

export async function formatTokenAmount(
  field: FieldFormatOptions,
  value: ArgumentValue,
  resolvePath: ResolvePath,
  containerChainId: number | undefined,
  metadata: DescriptorMetadata | undefined,
  externalDataProvider?: ExternalDataProvider,
): Promise<RenderFieldResult> {
  if (value.type !== "uint" && value.type !== "int") {
    return typeMismatch(value, "uint or int", "tokenAmount");
  }

  const amount = value.value;

  // When token param points to $.metadata.token, use metadata directly —
  // no chainId or external provider needed since we have the full token info.
  const metadataTokenResult = resolveMetadataToken(field, metadata);
  if (metadataTokenResult.hasMetadataRef) {
    if (!metadataTokenResult.token) {
      return {
        rendered: renderRaw(value),
        warning: warn(
          "FORMAT_PARAM_RESOLUTION_ERROR",
          "$.metadata.token is missing required ticker or decimals",
        ),
      };
    }
    return {
      rendered: renderTokenAmount(
        amount,
        metadataTokenResult.token,
        field,
        resolvePath,
      ),
    };
  }

  const chainIdResult = resolveChainId(field, resolvePath);
  if (chainIdResult.hasChainIdParam && chainIdResult.value === undefined) {
    return {
      rendered: renderRaw(value),
      warning: warn(
        "FORMAT_PARAM_RESOLUTION_ERROR",
        "chainId or chainIdPath param could not be resolved",
      ),
    };
  }
  const chainId = chainIdResult.hasChainIdParam
    ? chainIdResult.value
    : containerChainId;

  if (chainId === undefined) {
    return {
      rendered: renderRaw(value),
      warning: warn(
        "CONTAINER_MISSING_CHAIN_ID",
        "Cannot format tokenAmount without a chainId on the container",
      ),
    };
  }

  const tokenAddress = resolveTokenAddress(field, resolvePath);
  if (!tokenAddress) {
    return {
      rendered: renderRaw(value),
      warning: warn(
        "FORMAT_PARAM_RESOLUTION_ERROR",
        "token or tokenPath param could not be resolved",
      ),
    };
  }

  const checksumTokenAddress = toChecksumAddress(hexToBytes(tokenAddress));

  // Per ERC-7730: if tokenAddress matches nativeCurrencyAddress, format as native currency
  if (isNativeCurrencyAddress(tokenAddress, field, resolvePath)) {
    let chainInfo: ChainInfoResult | null = null;
    try {
      chainInfo =
        (await externalDataProvider?.resolveChainInfo?.(chainId)) ?? null;
    } catch {
      /* fall through */
    }
    if (!chainInfo) {
      return {
        rendered: renderRaw(value),
        tokenAddress: checksumTokenAddress,
        warning: warn("UNKNOWN_CHAIN", "Chain info could not be resolved"),
      };
    }
    return {
      rendered: renderTokenAmount(
        amount,
        chainInfo.nativeCurrency,
        field,
        resolvePath,
      ),
      tokenAddress: checksumTokenAddress,
    };
  }

  let token: TokenResult | null;
  try {
    token =
      (await externalDataProvider?.resolveToken?.(chainId, tokenAddress)) ??
      null;
  } catch {
    token = null;
  }
  if (!token) {
    return {
      rendered: renderRaw(value),
      tokenAddress: checksumTokenAddress,
      warning: warn("UNKNOWN_TOKEN", "Token could not be resolved"),
    };
  }

  return {
    rendered: renderTokenAmount(amount, token, field, resolvePath),
    tokenAddress: checksumTokenAddress,
  };
}

/**
 * Render a token amount with symbol, applying a threshold message if configured.
 */
export function renderTokenAmount(
  amount: bigint,
  token: TokenResult,
  field: FieldFormatOptions,
  resolvePath: ResolvePath,
): string {
  const msg = tokenAmountMessage(field, amount, resolvePath);
  if (msg) return `${msg} ${token.symbol}`;
  return `${formatAmountWithDecimals(amount, token.decimals)} ${token.symbol}`;
}

export function tokenAmountMessage(
  field: FieldFormatOptions,
  amount: bigint,
  resolvePath: ResolvePath,
): string | undefined {
  const params = field.params ?? {};
  const thresholdSpec = params.threshold;
  const message =
    typeof params.message === "string" ? params.message : "Unlimited";
  if (typeof thresholdSpec !== "string") {
    return undefined;
  }

  let threshold: bigint | undefined;
  const resolved = resolvePath(thresholdSpec);
  if (resolved === undefined) {
    threshold = parseBigInt(thresholdSpec);
  } else if (resolved.type === "uint" || resolved.type === "int") {
    threshold = resolved.value;
  } else if (resolved.type === "string") {
    threshold = parseBigInt(resolved.value);
  } else if (resolved.type === "bytes" || resolved.type === "bytes-slice") {
    threshold = bytesToUnsignedBigInt(resolved.bytes);
  }

  return threshold !== undefined && amount >= threshold ? message : undefined;
}

/**
 * When the token param points to `$.metadata.token`, the descriptor metadata
 * contains the ERC-20 token info (name, ticker, decimals) directly — the
 * contract itself is the token and doesn't need external resolution.
 *
 * Returns:
 * - `{ hasMetadataRef: false }` — token param does not reference $.metadata.token
 * - `{ hasMetadataRef: true, token: TokenResult }` — successfully resolved from metadata
 * - `{ hasMetadataRef: true, token: undefined }` — references $.metadata.token but metadata is missing/incomplete
 */
export function resolveMetadataToken(
  field: FieldFormatOptions,
  metadata: DescriptorMetadata | undefined,
):
  | { hasMetadataRef: false }
  | { hasMetadataRef: true; token: TokenResult | undefined } {
  const params = field.params ?? {};
  const tokenSpec = params.token ?? params.tokenPath;
  if (typeof tokenSpec !== "string" || tokenSpec !== "$.metadata.token") {
    return { hasMetadataRef: false };
  }

  const meta = metadata?.token;
  if (!meta?.ticker || meta.decimals === undefined) {
    return { hasMetadataRef: true, token: undefined };
  }

  return {
    hasMetadataRef: true,
    token: {
      name: meta.name ?? meta.ticker,
      symbol: meta.ticker,
      decimals: meta.decimals,
    },
  };
}

/**
 * Resolve the ERC-20 token address for a tokenAmount field.
 *
 * Per the spec, `token` takes priority over `tokenPath`. Both can be either
 * a constant address or a path reference.
 */
export function resolveTokenAddress(
  field: FieldFormatOptions,
  resolvePath: ResolvePath,
): string | undefined {
  const params = field.params ?? {};
  const token = params.token ?? params.tokenPath;
  if (typeof token !== "string") return undefined;

  // Constant address
  if (isAddressString(token)) {
    return token.toLowerCase();
  }

  // Any path ($., @., #., or bare) — resolve via the caller's closure
  const resolved = resolvedToAddress(resolvePath(token));
  if (resolved) {
    return bytesToHex(resolved.bytes).toLowerCase();
  }

  return undefined;
}

/**
 * Check whether a resolved token address matches one of the nativeCurrencyAddress
 * values in the field params. Values can be literal addresses or path references
 * (e.g. `$.metadata.constants.addressAsEth`).
 */
export function isNativeCurrencyAddress(
  tokenAddress: string,
  field: FieldFormatOptions,
  resolvePath: ResolvePath,
): boolean {
  const params = field.params ?? {};
  const spec = params.nativeCurrencyAddress;
  if (!spec) return false;

  const candidates = Array.isArray(spec) ? spec : [spec];

  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;

    // Literal address
    if (isAddressString(candidate)) {
      if (candidate.toLowerCase() === tokenAddress) return true;
      continue;
    }

    // Path reference — resolve and compare
    const resolved = resolvePath(candidate);
    if (resolved?.type === "address" || resolved?.type === "bytes-slice") {
      if (bytesToHex(resolved.bytes).toLowerCase() === tokenAddress)
        return true;
    } else if (resolved?.type === "string") {
      if (resolved.value.toLowerCase() === tokenAddress) return true;
    }
  }

  return false;
}

// ---------------------------------------------------------------------------
// nftName format
// ---------------------------------------------------------------------------

export async function formatNftName(
  field: FieldFormatOptions,
  value: ArgumentValue,
  resolvePath: ResolvePath,
  chainId: number | undefined,
  externalDataProvider?: ExternalDataProvider,
): Promise<RenderFieldResult> {
  if (value.type !== "uint" && value.type !== "int") {
    return typeMismatch(value, "uint or int", "nftName");
  }

  if (chainId === undefined) {
    return {
      rendered: renderRaw(value),
      warning: warn(
        "CONTAINER_MISSING_CHAIN_ID",
        "Cannot format nftName without a chainId on the container",
      ),
    };
  }

  const tokenId = value.value;
  const collectionAddress = resolveCollectionAddress(field, resolvePath);
  if (!collectionAddress) {
    return {
      rendered: renderRaw(value),
      warning: warn(
        "FORMAT_PARAM_RESOLUTION_ERROR",
        "collection or collectionPath param could not be resolved",
      ),
    };
  }

  let collection: NftCollectionNameResult | null;
  try {
    collection =
      (await externalDataProvider?.resolveNftCollectionName?.(
        chainId,
        collectionAddress,
      )) ?? null;
  } catch {
    collection = null;
  }
  if (!collection) {
    return {
      rendered: renderRaw(value),
      warning: warn(
        "UNKNOWN_NFT_COLLECTION",
        "NFT collection name could not be resolved",
      ),
    };
  }

  return {
    rendered: `${collection.name} #${tokenId.toString()}`,
  };
}

/**
 * Resolve the NFT collection address for an nftName field.
 *
 * Per the spec, `collection` takes priority over `collectionPath`. Both can be
 * either a constant address or a path reference.
 */
export function resolveCollectionAddress(
  field: FieldFormatOptions,
  resolvePath: ResolvePath,
): string | undefined {
  const params = field.params ?? {};
  const collection = params.collection ?? params.collectionPath;
  if (typeof collection !== "string") return undefined;

  // Constant address
  if (isAddressString(collection)) {
    return collection.toLowerCase();
  }

  // Any path ($., @., #., or bare) — resolve via the caller's closure
  const resolved = resolvedToAddress(resolvePath(collection));
  if (resolved) {
    return bytesToHex(resolved.bytes).toLowerCase();
  }

  return undefined;
}

// ---------------------------------------------------------------------------
// date format
// ---------------------------------------------------------------------------

export async function formatDate(
  value: ArgumentValue,
  fieldOptions: FieldFormatOptions,
  chainId: number | undefined,
  externalDataProvider?: ExternalDataProvider,
): Promise<RenderFieldResult> {
  if (value.type !== "uint" && value.type !== "int")
    return typeMismatch(value, "uint or int", "date");
  const encoding = fieldOptions.params?.encoding;

  if (encoding === "timestamp") {
    try {
      return formatTimestamp(value.value);
    } catch {
      return {
        rendered: renderRaw(value),
        warning: warn(
          "UNKNOWN_ENCODING",
          "Timestamp is too large to show as a date",
        ),
      };
    }
  }

  if (encoding === "blockheight") {
    if (chainId === undefined) {
      return {
        rendered: renderRaw(value),
        warning: warn(
          "CONTAINER_MISSING_CHAIN_ID",
          "Cannot format blockheight without a chainId on the container",
        ),
      };
    }

    try {
      const result = await externalDataProvider?.resolveBlockTimestamp?.(
        chainId,
        value.value,
      );
      if (result) return formatTimestamp(BigInt(result.timestamp));
    } catch {
      // Same fallback as a null result.
    }
    return {
      rendered: renderRaw(value),
      warning: warn("UNKNOWN_BLOCK", "Block timestamp could not be resolved"),
    };
  }

  return {
    rendered: renderRaw(value),
    warning: warn(
      "UNKNOWN_ENCODING",
      `Unsupported or missing encoding: ${encoding ?? "(none)"}`,
    ),
  };
}

/**
 * Format a Unix timestamp (seconds) as an RFC 3339 date string in UTC.
 * Throws when a `Date` cannot hold it (more than 8,640,000,000,000 seconds
 * before or after 1970): the getters below would return NaN.
 */
export function formatTimestamp(seconds: bigint): RenderFieldResult {
  const date = new Date(Number(seconds) * 1000);
  if (Number.isNaN(date.getTime()))
    throw new Error("Timestamp is outside the range of a Date");
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  const hours = String(date.getUTCHours()).padStart(2, "0");
  const minutes = String(date.getUTCMinutes()).padStart(2, "0");
  const secs = String(date.getUTCSeconds()).padStart(2, "0");
  return {
    rendered: `${year}-${month}-${day} ${hours}:${minutes}:${secs}Z`,
  };
}

// ---------------------------------------------------------------------------
// duration format
// ---------------------------------------------------------------------------

export function formatDuration(value: ArgumentValue): RenderFieldResult {
  if (value.type !== "uint" && value.type !== "int")
    return typeMismatch(value, "uint or int", "duration");

  const totalSeconds = value.value < 0n ? -value.value : value.value;
  const hours = totalSeconds / 3600n;
  const minutes = (totalSeconds % 3600n) / 60n;
  const secs = totalSeconds % 60n;

  const hh = hours.toString().padStart(2, "0");
  const mm = minutes.toString().padStart(2, "0");
  const ss = secs.toString().padStart(2, "0");

  return { rendered: `${hh}:${mm}:${ss}` };
}

// ---------------------------------------------------------------------------
// unit format
// ---------------------------------------------------------------------------

const SI_PREFIXES: [bigint, string][] = [
  [10n ** 24n, "Y"],
  [10n ** 21n, "Z"],
  [10n ** 18n, "E"],
  [10n ** 15n, "P"],
  [10n ** 12n, "T"],
  [10n ** 9n, "G"],
  [10n ** 6n, "M"],
  [10n ** 3n, "k"],
];

export function formatUnit(
  value: ArgumentValue,
  fieldOptions: FieldFormatOptions,
  metadata: DescriptorMetadata | undefined,
): RenderFieldResult {
  if (value.type !== "uint" && value.type !== "int")
    return typeMismatch(value, "uint or int", "unit");

  const params = fieldOptions.params ?? {};
  const base = resolveUnitBase(params.base, metadata);
  const decimals = params.decimals ?? 0;
  const prefix = params.prefix === true;

  const formatted = formatAmountWithDecimals(value.value, decimals);

  if (!prefix) {
    return { rendered: `${formatted}${base}` };
  }

  // SI prefix mode: find the largest prefix that divides evenly or minimizes the significand
  // Work with the raw bigint value, then apply decimals + SI exponent together
  const raw = value.value;
  for (const [factor, symbol] of SI_PREFIXES) {
    // Total divisor is factor * 10^decimals
    const totalFactor = factor * 10n ** BigInt(decimals);
    if (raw >= totalFactor) {
      const scaled = formatAmountWithDecimals(
        raw,
        decimals + Number(bigintLog10(factor)),
      );
      return { rendered: `${scaled}${symbol}${base}` };
    }
  }

  return { rendered: `${formatted}${base}` };
}

/**
 * The `base` param is either a literal unit symbol ("ETH", "%") or a
 * `$.metadata.*` reference pointing at a string constant.
 */
function resolveUnitBase(
  spec: string | undefined,
  metadata: DescriptorMetadata | undefined,
): string {
  if (!spec) return "";
  if (!spec.startsWith("$.metadata.")) return spec;
  const resolved = resolveMetadataValue(metadata, spec);
  return typeof resolved === "string" ? resolved : "";
}

function bigintLog10(n: bigint): number {
  let count = 0;
  let v = n;
  while (v >= 10n) {
    v /= 10n;
    count++;
  }
  return count;
}

// ---------------------------------------------------------------------------
// enum format
// ---------------------------------------------------------------------------

export function formatEnum(
  field: FieldFormatOptions,
  value: ArgumentValue,
  metadata: DescriptorMetadata | undefined,
  slice?: Uint8Array,
): RenderFieldResult {
  const { mask } = field.params ?? {};
  let key: ArgumentValue = slice ? { type: "bytes", bytes: slice } : value;
  if (mask !== undefined) key = applyMask(value, mask);
  const label = resolveEnumLabel(field, key, metadata);
  if (!label) {
    return {
      rendered: renderRaw(value),
      warning: warn(
        "FORMAT_PARAM_RESOLUTION_ERROR",
        "The meaning of this enum value is not known",
      ),
    };
  }
  return { rendered: label };
}

/** The label of the enum at `$ref` for a value. */
export function resolveEnumLabel(
  field: FieldFormatOptions,
  value: ArgumentValue,
  metadata: DescriptorMetadata | undefined,
): string | undefined {
  const reference = field.params?.$ref;
  if (typeof reference !== "string") return undefined;
  const entries = resolveMetadataValue(metadata, reference);
  if (!entries || typeof entries !== "object") return undefined;
  const label = selectEntry(entries as Record<string, unknown>, value);
  return typeof label === "string" ? label : undefined;
}

// ---------------------------------------------------------------------------
// chainId format
// ---------------------------------------------------------------------------

export async function formatChainId(
  value: ArgumentValue,
  externalDataProvider?: ExternalDataProvider,
): Promise<RenderFieldResult> {
  if (value.type !== "uint" && value.type !== "int") {
    return typeMismatch(value, "uint or int", "chainId");
  }

  const id = Number(value.value);
  let chainInfo: ChainInfoResult | null = null;
  try {
    chainInfo = (await externalDataProvider?.resolveChainInfo?.(id)) ?? null;
  } catch {
    /* fall through */
  }
  if (!chainInfo) {
    return {
      rendered: renderRaw(value),
      warning: warn("UNKNOWN_CHAIN", "Chain info could not be resolved"),
    };
  }

  return { rendered: chainInfo.name };
}

// ---------------------------------------------------------------------------
// calldata format (embedded calldata)
// ---------------------------------------------------------------------------

async function formatCalldata(
  value: ArgumentValue,
  fieldOptions: FieldFormatOptions,
  resolvePath: ResolvePath,
  containerChainId: number | undefined,
  formatCalldata?: FormatCalldata,
): Promise<RenderFieldResult> {
  if (value.type !== "bytes") {
    return typeMismatch(value, "bytes", "calldata");
  }

  const callee = resolveCallee(fieldOptions, resolvePath);
  if (!callee) {
    return {
      rendered: renderRaw(value),
      warning: warn(
        "FORMAT_PARAM_RESOLUTION_ERROR",
        "callee or calleePath param could not be resolved",
      ),
    };
  }

  const chainIdResult = resolveChainId(fieldOptions, resolvePath);
  if (chainIdResult.hasChainIdParam && chainIdResult.value === undefined) {
    return {
      rendered: renderRaw(value),
      warning: warn(
        "FORMAT_PARAM_RESOLUTION_ERROR",
        "chainId or chainIdPath param could not be resolved",
      ),
    };
  }

  const chainId = chainIdResult.hasChainIdParam
    ? chainIdResult.value
    : containerChainId;

  if (chainId === undefined) {
    return {
      rendered: renderRaw(value),
      warning: warn(
        "CONTAINER_MISSING_CHAIN_ID",
        "Cannot format embedded calldata without a chainId on the container",
      ),
    };
  }

  if (!formatCalldata) {
    return {
      rendered: renderRaw(value),
      warning: warn(
        "EMBEDDED_CALLDATA_NOT_SUPPORTED",
        "Embedded calldata formatting is not available",
      ),
    };
  }

  const params = fieldOptions.params ?? {};
  const selector = resolveSelectorParam(fieldOptions, resolvePath);
  const namesSelector =
    params.selector !== undefined || params.selectorPath !== undefined;
  if (params.selector !== undefined && params.selectorPath !== undefined) {
    invalidDescriptor("calldata sets both selector and selectorPath");
  }
  if (namesSelector && selector?.length !== 4) {
    invalidDescriptor("selector or selectorPath must give 4 bytes");
  }
  const operation =
    params.operation === undefined
      ? undefined
      : resolveOperation(params.operation, resolvePath);
  const amount = resolveAmountParam(fieldOptions, resolvePath);
  const spender = resolveSpenderParam(fieldOptions, resolvePath);
  // A delegatecall ignores both. Else a default would hide the error.
  if (operation !== "DELEGATECALL") {
    const unresolved =
      amount === undefined &&
      (params.amount !== undefined || params.amountPath !== undefined)
        ? "amount or amountPath"
        : spender === undefined &&
            (params.spender !== undefined || params.spenderPath !== undefined)
          ? "spender or spenderPath"
          : undefined;
    if (unresolved) {
      return {
        rendered: renderRaw(value),
        warning: warn(
          "FORMAT_PARAM_RESOLUTION_ERROR",
          `${unresolved} param could not be resolved`,
        ),
      };
    }
  }
  const data = selector
    ? bytesToHex(new Uint8Array([...selector, ...value.bytes]))
    : bytesToHex(value.bytes);
  const { embedded, warning } = await formatNestedCall(
    { chainId, callee, data, operation, amount, spender },
    resolvePath,
    formatCalldata,
  );
  if (chainId !== containerChainId) embedded.chainId = chainId;

  return {
    rendered: data,
    embeddedCalldata: embedded,
    ...(warning && { warning }),
  };
}

/**
 * Resolve the callee address for an embedded calldata field.
 * Accepts `callee` or `calleePath` as a constant address or path reference.
 */
function resolveCallee(
  field: FieldFormatOptions,
  resolvePath: ResolvePath,
): string | undefined {
  const params = field.params ?? {};
  const spec = params.callee ?? params.calleePath;
  if (typeof spec !== "string") return undefined;

  if (isAddressString(spec)) {
    return spec.toLowerCase();
  }

  const resolved = resolvedToAddress(resolvePath(spec));
  if (resolved) {
    return bytesToHex(resolved.bytes).toLowerCase();
  }

  return undefined;
}

/**
 * Resolve the native currency amount for embedded calldata.
 * Maps to `@.value` in the nested transaction's container paths.
 * Returns undefined if the param is not set or gives no amount.
 */
function resolveAmountParam(
  field: FieldFormatOptions,
  resolvePath: ResolvePath,
): bigint | undefined {
  const params = field.params ?? {};
  // The schema types the `amount` constant as an integer.
  if (typeof params.amount === "number") {
    return Number.isInteger(params.amount) ? BigInt(params.amount) : undefined;
  }
  const spec = params.amount ?? params.amountPath;
  if (typeof spec !== "string") return parseAmount(spec);

  const resolved = resolvePath(spec);
  if (resolved === undefined) return parseAmount(spec);
  if (resolved.type === "uint" || resolved.type === "int") {
    return resolved.value >= 0n ? resolved.value : undefined;
  }
  if (resolved.type === "string") return parseAmount(resolved.value);
  if (resolved.type === "bytes" || resolved.type === "bytes-slice") {
    // A slice past the end of the data is empty.
    return resolved.bytes.length > 0
      ? bytesToUnsignedBigInt(resolved.bytes)
      : undefined;
  }

  return undefined;
}

/**
 * Resolve the spender address for embedded calldata.
 * Maps to `@.from` in the nested transaction's container paths.
 * Returns undefined if the param is not set or gives no address.
 */
function resolveSpenderParam(
  field: FieldFormatOptions,
  resolvePath: ResolvePath,
): string | undefined {
  const params = field.params ?? {};
  const spec = params.spender ?? params.spenderPath;
  if (typeof spec !== "string") return undefined;

  if (isAddressString(spec)) {
    return spec.toLowerCase();
  }

  const resolved = resolvedToAddress(resolvePath(spec));
  if (resolved) {
    return bytesToHex(resolved.bytes).toLowerCase();
  }

  return undefined;
}

/**
 * Resolve the selector for embedded calldata.
 * Returns 4 bytes if specified, or undefined to use the first 4 bytes of the calldata.
 */
function resolveSelectorParam(
  field: FieldFormatOptions,
  resolvePath: ResolvePath,
): Uint8Array | undefined {
  const params = field.params ?? {};
  const spec = params.selector ?? params.selectorPath;
  if (typeof spec !== "string") return undefined;

  if (spec.startsWith("0x") && spec.length === 10) {
    return hexToBytes(spec);
  }

  const resolved = resolvePath(spec);
  if (resolved?.type === "bytes") return resolved.bytes.slice(0, 4);
  if (resolved?.type === "bytes-slice") return resolved.bytes.slice(0, 4);

  return undefined;
}

// ---------------------------------------------------------------------------
// addressName format
// ---------------------------------------------------------------------------

export async function formatAddressName(
  value: ArgumentValue,
  field: FieldFormatOptions,
  resolvePath: ResolvePath,
  externalDataProvider?: ExternalDataProvider,
  callerIsNotSender = false,
): Promise<RenderFieldResult> {
  const address = toAddressValue(value, "addressName");
  if ("fallback" in address) return address.fallback;
  let checksumAddress = toChecksumAddress(address.value.bytes);
  let normalized = checksumAddress.toLowerCase();

  // Per ERC-7730: if the address matches senderAddress, display "Sender"
  // and substitute the address with @.from
  if (isSenderAddress(normalized, field, resolvePath)) {
    const fromResolved = resolvePath("@.from");
    if (fromResolved?.type === "address") {
      checksumAddress = toChecksumAddress(fromResolved.bytes);
      normalized = checksumAddress.toLowerCase();
    }
    // The caller of a nested call can be a contract, which has its own name.
    if (!callerIsNotSender) {
      return { rendered: "Sender", rawAddress: checksumAddress };
    }
  }

  const params = field.params ?? {};

  const acceptedTypes = params.types;
  const sources = params.sources;

  const tryLocal = !sources || sources.includes("local");
  const tryEns = !sources || sources.includes("ens");

  const typeMismatchWarning = acceptedTypes?.length
    ? warn(
        "ADDRESS_TYPE_MISMATCH",
        `Resolved address type does not match expected types [${acceptedTypes.join(", ")}]`,
      )
    : undefined;

  // Try local wallet names
  if (tryLocal && externalDataProvider?.resolveLocalName) {
    try {
      const result = await externalDataProvider.resolveLocalName(
        normalized,
        acceptedTypes,
      );
      if (result) {
        return {
          rendered: result.name,
          rawAddress: checksumAddress,
          warning: result.typeMatch ? undefined : typeMismatchWarning,
        };
      }
    } catch {
      // Fall through to next resolution method or raw fallback
    }
  }

  // Try ENS
  if (tryEns && externalDataProvider?.resolveEnsName) {
    try {
      const result = await externalDataProvider.resolveEnsName(
        normalized,
        acceptedTypes,
      );
      if (result) {
        return {
          rendered: result.name,
          rawAddress: checksumAddress,
          warning: result.typeMatch ? undefined : typeMismatchWarning,
        };
      }
    } catch {
      // Fall through to raw fallback
    }
  }

  // Raw address fallback — resolution was expected but failed
  return {
    rendered: checksumAddress,
    rawAddress: checksumAddress,
    warning: warn("UNKNOWN_ADDRESS", "Address name could not be resolved"),
  };
}

/**
 * Check whether a resolved address matches one of the senderAddress
 * values in the field params. Per ERC-7730, when the field value equals
 * a senderAddress, it is interpreted as the sender referenced by @.from.
 */
export function isSenderAddress(
  address: string,
  field: FieldFormatOptions,
  resolvePath: ResolvePath,
): boolean {
  const params = field.params ?? {};
  const spec = params.senderAddress;
  if (!spec) return false;

  const candidates = Array.isArray(spec) ? spec : [spec];

  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;

    // Literal address
    if (isAddressString(candidate)) {
      if (candidate.toLowerCase() === address) return true;
      continue;
    }

    // Path reference — resolve and compare
    const resolved = resolvePath(candidate);
    if (resolved?.type === "address" || resolved?.type === "bytes-slice") {
      if (bytesToHex(resolved.bytes).toLowerCase() === address) return true;
    } else if (resolved?.type === "string") {
      if (resolved.value.toLowerCase() === address) return true;
    }
  }

  return false;
}

// ---------------------------------------------------------------------------
// tokenTicker format
// ---------------------------------------------------------------------------

export async function formatTokenTicker(
  value: ArgumentValue,
  fieldOptions: FieldFormatOptions,
  resolvePath: ResolvePath,
  containerChainId: number | undefined,
  externalDataProvider?: ExternalDataProvider,
): Promise<RenderFieldResult> {
  const address = toAddressValue(value, "tokenTicker");
  if ("fallback" in address) return address.fallback;
  const tokenValue = address.value;

  const tokenAddress = bytesToHex(tokenValue.bytes).toLowerCase();
  const chainIdResult = resolveChainId(fieldOptions, resolvePath);
  if (chainIdResult.hasChainIdParam && chainIdResult.value === undefined) {
    return {
      rendered: renderRaw(tokenValue),
      warning: warn(
        "FORMAT_PARAM_RESOLUTION_ERROR",
        "chainId or chainIdPath param could not be resolved",
      ),
    };
  }
  const chainId = chainIdResult.hasChainIdParam
    ? chainIdResult.value
    : containerChainId;

  if (chainId === undefined) {
    return {
      rendered: renderRaw(tokenValue),
      warning: warn(
        "CONTAINER_MISSING_CHAIN_ID",
        "Cannot format tokenTicker without a chainId",
      ),
    };
  }

  let token: TokenResult | null;
  try {
    token =
      (await externalDataProvider?.resolveToken?.(chainId, tokenAddress)) ??
      null;
  } catch {
    token = null;
  }
  if (!token) {
    return {
      rendered: renderRaw(tokenValue),
      warning: warn("UNKNOWN_TOKEN", "Token could not be resolved"),
    };
  }

  return { rendered: token.symbol };
}

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

/**
 * Resolve the chain ID from params.chainId or params.chainIdPath.
 *
 * Returns:
 * - `{ hasChainIdParam: false }` — neither chainId nor chainIdPath is present
 * - `{ hasChainIdParam: true, value: number }` — successfully resolved
 * - `{ hasChainIdParam: true, value: undefined }` — param was present but could not be resolved
 */
export function resolveChainId(
  field: FieldFormatOptions,
  resolvePath: ResolvePath,
):
  | { hasChainIdParam: false }
  | { hasChainIdParam: true; value: number | undefined } {
  const params = field.params ?? {};
  const spec = params.chainId ?? params.chainIdPath;
  if (spec === undefined) return { hasChainIdParam: false };

  if (typeof spec === "number") return { hasChainIdParam: true, value: spec };

  if (typeof spec === "string") {
    const n = Number(spec);
    if (Number.isInteger(n) && n > 0)
      return { hasChainIdParam: true, value: n };

    const resolved = resolvePath(spec);
    let resolvedN: bigint | undefined;
    if (resolved?.type === "uint" || resolved?.type === "int") {
      resolvedN = resolved.value;
    } else if (resolved?.type === "bytes" || resolved?.type === "bytes-slice") {
      resolvedN = bytesToUnsignedBigInt(resolved.bytes);
    }

    if (resolvedN !== undefined && resolvedN <= Number.MAX_SAFE_INTEGER) {
      return {
        hasChainIdParam: true,
        value: Number(resolvedN),
      };
    }
  }

  return { hasChainIdParam: true, value: undefined };
}

/**
 * Read the address of an addressName or tokenTicker value. Accepts an
 * address, or a bytes32 that holds an EVM address in its low 20 bytes (as
 * cross-chain contracts store it). A bytes32 with non-zero top 12 bytes is
 * not an EVM address (e.g. a Solana key): render it as hex, without a name.
 */
function toAddressValue(
  value: ArgumentValue,
  format: "addressName" | "tokenTicker",
):
  | { value: Extract<ArgumentValue, { type: "address" }> }
  | { fallback: RenderFieldResult } {
  if (value.type === "address") return { value };
  if (value.type !== "bytes" || value.bytes.length !== 32) {
    return { fallback: typeMismatch(value, "address or bytes32", format) };
  }
  if (value.bytes.subarray(0, 12).some((b) => b !== 0)) {
    return {
      fallback: {
        rendered: renderRaw(value),
        warning:
          format === "addressName"
            ? warn(
                "UNKNOWN_ADDRESS",
                "Address name could not be resolved: value is not an EVM address",
              )
            : warn(
                "UNKNOWN_TOKEN",
                "Token could not be resolved: value is not an EVM address",
              ),
      },
    };
  }
  return { value: { type: "address", bytes: value.bytes.slice(12) } };
}

export function typeMismatch(
  value: ArgumentValue,
  expected: string,
  format: DescriptorFieldFormatType,
): RenderFieldResult {
  return {
    rendered: renderRaw(value),
    warning: warn(
      "ARGUMENT_TYPE_MISMATCH",
      `Format ${format} expects ${expected} but got ${value.type}`,
    ),
  };
}
